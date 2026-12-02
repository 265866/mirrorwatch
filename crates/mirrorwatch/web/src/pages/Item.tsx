import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, get, itemPath, repoApi } from "../api/client";
import type { ItemDetail, ItemSummary, Kind } from "../api/types";
import { IconBranch, IconDownload, IconExternal, IconPlus, IconRotate } from "../components/icons";
import { ItemFacts } from "../components/ItemFacts";
import { ReasonText, stateSentence } from "../components/StateReason";
import { Page } from "../components/Shell";
import { Badge, CodeSkeleton, Empty, ErrorState, KindIcon, Menu, type MenuItem, Pill, Skeleton, SkeletonList, Spinner, StatusIcon, Tabs, When } from "../components/ui";
import { refKind, refName, shortOid } from "../lib/format";
import { refreshOverview, useOverview } from "../lib/overviewStore";
import { usePageMenuItems } from "../lib/pageMenu";
import { Link, useLocation, withQuery } from "../lib/router";
import { itemHref, itemStatus, KIND_LABEL, upstreamUrl } from "../lib/status";
import { clearToastsAbout, toast } from "../lib/toast";
import { prefetch, useAction, useApi } from "../lib/useApi";
import { CodeTab } from "./github/Code";
import { CommitsTab } from "./github/Commits";
import { CommitPage, CompareTab } from "./github/Compare";
import { ReleasesTab } from "./github/Releases";
import { SnapshotsTab } from "./github/Snapshots";
import { ModelBody } from "./Model";

export type GithubDetail = Extract<ItemDetail, { kind: "github" }>;
export type ModelDetail = Extract<ItemDetail, { kind: "huggingface" }>;

/** A view inside the item, such as an open file, a file's history, a commit or a compare result. */
function deepView(kind: Kind, rest: string[], params: URLSearchParams): string | null {
    if (kind !== "github") return params.has("file") ? (params.get("file") ?? null) : null;
    const tab = rest[0] ?? "code";
    if (tab === "commit") return `commit ${(rest[1] ?? "").slice(0, 7)}`;
    if (tab === "code" && params.has("file")) return params.get("file")?.split("/").pop() ?? "file";
    if (tab === "commits" && params.has("path")) return `history of ${params.get("path")?.split("/").pop() ?? ""}`;
    if (tab === "compare" && params.has("from")) return "compare";
    return null;
}

/**
 * `/items/{kind}/{owner}/{name}` and, for a repository, a tab after it. Code is the default tab.
 * The header paints at once from the overview's copy of the item while the item itself and,
 * for a repository, its refs are read side by side.
 */
export function ItemPage({ kind, name, rest }: { kind: Kind; name: string; rest: string[] }) {
    const read = useApi<ItemDetail>(itemPath(kind, name));
    const overview = useOverview();
    const { params } = useLocation();
    const detail = read.data;
    const known = overview.data?.items.find((entry) => entry.kind === kind && entry.name === name) ?? null;
    const summary: ItemSummary | null = detail ?? known;
    // Once the overview says the repository has a copy, its refs are read alongside the item.
    const hasCopy = kind === "github" && (known?.versions ?? 0) > 0;
    useEffect(() => {
        if (hasCopy) prefetch(repoApi(name).refs());
    }, [hasCopy, name]);
    // A toast about this item, such as a pass that names it, is done once the item is open.
    useEffect(() => clearToastsAbout(`${kind}:${name}`), [kind, name]);
    const deep = deepView(kind, rest, params);
    const crumbs = deep ? [{ href: "/", label: "Overview" }, { href: itemHref(kind, name), label: name }] : [{ href: "/", label: "Overview" }];
    // A commit opened from a compare has a step back to that compare.
    const from = params.get("from");
    const to = params.get("to");
    if (rest[0] === "commit" && from && to) {
        const ref = params.get("ref");
        crumbs.push({ href: withQuery(`${itemHref(kind, name)}/compare`, { ref, from, to }), label: `compare ${ref ? `${refName(ref)} ` : ""}${shortOid(from)}…${shortOid(to)}` });
    }
    const page = (body: ReactNode, bar?: ReactNode) => (
        <Page title={deep ?? name} crumbs={crumbs} updatedAt={read.updatedAt} refreshing={read.loading} onRefresh={read.reload} bar={bar}>
            {body}
        </Page>
    );

    if (!summary) {
        if (read.errorStatus === 404) return page(<NotWatched kind={kind} name={name} />);
        if (read.error) return page(<ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />);
        return page(<ItemSkeleton kind={kind} name={name} />);
    }
    const onChanged = () => {
        read.reload();
        void refreshOverview();
    };
    return page(
        <div className={deep ? "item deep" : "item"}>
            <Header item={summary} detail={detail} deep={deep !== null} onChanged={onChanged} />
            {/* One slot under the header for every condition, the same on every tab; Compare has its own summary of a force-push. */}
            <StatusStrips item={summary} rewrite={kind === "github" && rest[0] !== "compare"} />
            {read.error && detail ? <ErrorState message={`Showing the last read: ${read.error}`} status={read.errorStatus} onRetry={read.reload} /> : null}
            {read.error && !detail ? (
                <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />
            ) : kind === "github" ? (
                <GithubBody summary={summary} item={detail?.kind === "github" ? detail : null} rest={rest} />
            ) : detail?.kind === "huggingface" ? (
                <ModelBody item={detail} />
            ) : (
                <div className="list">
                    <SkeletonList rows={4} />
                </div>
            )}
        </div>,
        <PhoneBar item={summary} deep={deep !== null} onChanged={onChanged} />,
    );
}

/** Whether the page is still showing this item, so a toast doesn't link to where you already are. */
function onItemPage(item: ItemSummary) {
    return window.location.pathname.startsWith(itemHref(item.kind, item.name));
}

/**
 * Checks one item now through `POST …/check`, then reads the item every second until its
 * `last_checked_at` moves, and says what changed.
 */
function useItemCheck(item: ItemSummary, onDone: () => void) {
    const [checking, setChecking] = useState(false);
    const running = useRef(false);
    const run = async () => {
        if (running.current) return;
        running.current = true;
        setChecking(true);
        const before = item.last_checked_at;
        const subject = () => (onItemPage(item) ? { label: item.name } : { label: item.name, href: itemHref(item.kind, item.name) });
        try {
            await api.checkItem(item.kind, item.name);
            const deadline = Date.now() + 5 * 60_000;
            while (Date.now() < deadline) {
                await new Promise((resolve) => window.setTimeout(resolve, 1000));
                const after = await get<ItemDetail>(itemPath(item.kind, item.name));
                if (after.last_checked_at === before) continue;
                const status = itemStatus(after);
                const copied = after.last_success_at !== item.last_success_at;
                const message =
                    after.availability === "available" && after.consecutive_failures === 0
                        ? item.consecutive_failures > 0 || item.availability !== "available"
                            ? `Back up${copied ? " · copied" : ""}`
                            : `Up${copied ? " · copied" : " · no change"}`
                        : status.label;
                toast(message, { tone: status.tone, subject: subject(), about: `${item.kind}:${item.name}` });
                onDone();
                return;
            }
            toast("Check still running", { tone: "neutral", subject: subject(), about: `${item.kind}:${item.name}` });
        } catch (error) {
            toast(`Couldn't be checked: ${error instanceof Error ? error.message : String(error)}`, { tone: "danger", subject: subject(), about: `${item.kind}:${item.name}` });
        } finally {
            running.current = false;
            setChecking(false);
        }
    };
    return { checking, run: () => void run() };
}

/** Puts an item back on the watchlist with its note, and its releases setting when known. */
function useWatchAgain(item: ItemSummary, detail: ItemDetail | null, onDone: () => void) {
    const action = useAction();
    const releases = detail?.kind === "github" ? detail.releases_kept : item.kind === "github";
    const run = () =>
        void action
            .run(() => api.addEntry({ kind: item.kind, name: item.name, note: item.note, releases }))
            .then((ok) => {
                if (!ok) return;
                toast("Watched again", { tone: "ok", subject: { label: item.name }, about: `${item.kind}:${item.name}` });
                onDone();
            });
    return { busy: action.busy, error: action.error, run };
}

/** Sticks with the tabs once the header scrolls away, so the item stays named. */
function TabsLead({ item }: { item: ItemSummary }) {
    const status = itemStatus(item);
    return (
        <span className="tabs-lead-inner">
            <span className="tabs-lead-name">{item.name}</span>
            <Pill tone={status.tone}>{status.word}</Pill>
        </span>
    );
}

function GithubBody({ summary, item, rest }: { summary: ItemSummary; item: GithubDetail | null; rest: string[] }) {
    const base = itemHref("github", summary.name);
    const tab = rest[0] ?? "code";
    const { params } = useLocation();
    const noCopy = summary.versions === 0;
    const noCopyTitle = "No copy yet";
    // Code, Commits and Compare keep the snapshot and ref on screen; from a commit, Commits goes back to its list, filter included.
    const state = { snapshot: params.get("snapshot"), ref: params.get("ref") };
    const codeHref = withQuery(base, state);
    const commitsHref = withQuery(`${base}/commits`, tab === "commit" ? { ...state, path: params.get("path") } : state);
    const compareHref = withQuery(`${base}/compare`, { ref: params.get("ref") });
    const releases = item?.releases.length;
    return (
        <>
            <Tabs
                label="Repository"
                lead={<TabsLead item={summary} />}
                tabs={[
                    { href: codeHref, label: "Code", current: tab === "code", disabled: noCopy ? noCopyTitle : undefined },
                    { href: commitsHref, label: "Commits", current: tab === "commits" || tab === "commit", disabled: noCopy ? noCopyTitle : undefined },
                    { href: `${base}/snapshots`, label: "Snapshots", count: summary.versions, current: tab === "snapshots", disabled: noCopy ? noCopyTitle : undefined },
                    { href: compareHref, label: "Compare", current: tab === "compare", disabled: noCopy ? noCopyTitle : undefined },
                    {
                        href: `${base}/releases`,
                        label: "Releases",
                        count: releases,
                        current: tab === "releases",
                        // Before the item arrives, the overview's file count already says whether there are any.
                        disabled: item ? (item.releases.length === 0 ? (item.releases_kept ? "No releases yet" : "Releases are off") : undefined) : summary.files === 0 ? "No releases yet" : undefined,
                    },
                ]}
            />
            <div className="tab-body">
                {item ? (
                    <GithubTab item={item} tab={tab} rest={rest} />
                ) : noCopy && tab !== "releases" ? (
                    <p className="notice-line">No copy yet</p>
                ) : (
                    <TabSkeleton tab={tab} file={params.has("file")} />
                )}
            </div>
        </>
    );
}

/** The shape of the tab while the item is read: pickers, then a list or, for an open file, code. */
function TabSkeleton({ tab, file = false }: { tab: string; file?: boolean }) {
    const pickers = tab === "code" || tab === "commits";
    return (
        <div className="tab-stack" aria-busy="true">
            {pickers ? (
                <div className="toolbar">
                    <span className="picker-button skeleton-picker">
                        <Skeleton width={120} />
                    </span>
                    <span className="picker-button skeleton-picker">
                        <Skeleton width={90} />
                    </span>
                </div>
            ) : null}
            {file ? (
                <div className="code-card">
                    <div className="file-bar">
                        <div className="file-bar-row">
                            <Skeleton width={140} />
                        </div>
                    </div>
                    <CodeSkeleton />
                </div>
            ) : (
                <div className="list">
                    <SkeletonList rows={8} />
                </div>
            )}
        </div>
    );
}

function GithubTab({ item, tab, rest }: { item: GithubDetail; tab: string; rest: string[] }) {
    const noCopy = item.snapshots.length === 0 && ["code", "commits", "commit", "compare", "snapshots"].includes(tab);
    if (noCopy) return <p className="notice-line">No copy yet</p>;
    switch (tab) {
        case "code":
            return <CodeTab item={item} />;
        case "commits":
            return <CommitsTab item={item} />;
        case "commit":
            return <CommitPage item={item} oid={rest[1] ?? ""} />;
        case "compare":
            return <CompareTab item={item} />;
        case "snapshots":
            return <SnapshotsTab item={item} />;
        case "releases":
            return <ReleasesTab item={item} />;
        default:
            return (
                <Empty
                    action={
                        <Link className="btn sm" href={itemHref("github", item.name)}>
                            Code
                        </Link>
                    }
                >
                    No such tab
                </Empty>
            );
    }
}

function useItemActions(item: ItemSummary, detail: ItemDetail | null, onChanged: () => void) {
    const check = useItemCheck(item, onChanged);
    const watch = useWatchAgain(item, detail, onChanged);
    const hasCopy = item.versions > 0;
    const bundle = item.kind === "github" ? repoApi(item.name).bundle() : null;
    const menu: MenuItem[] = [];
    if (!item.watched) menu.push({ label: watch.busy ? "Watching…" : "Watch again", icon: <IconPlus size={14} />, disabled: watch.busy, onSelect: watch.run });
    menu.push({ label: check.checking ? "Checking…" : "Check now", icon: <IconRotate size={14} />, disabled: check.checking, onSelect: check.run });
    if (bundle && hasCopy) menu.push({ label: "Bundle", icon: <IconDownload size={14} />, href: bundle, download: true });
    menu.push({ label: `Open on ${KIND_LABEL[item.kind]}`, icon: <IconExternal size={14} />, href: upstreamUrl(item.kind, item.name), external: true });
    return { check, watch, hasCopy, bundle, menu };
}

/**
 * One row on every view: kind, name, status (unless a strip below states it), note · last copy,
 * then the actions, with Check now always in the same place. The note gives way first, then the
 * name, which keeps at least a few characters.
 */
function Header({ item, detail, deep, onChanged }: { item: ItemSummary; detail: ItemDetail | null; deep: boolean; onChanged: () => void }) {
    const status = itemStatus(item);
    const { check, watch, hasCopy, bundle, menu } = useItemActions(item, detail, onChanged);
    const strip = hasStatusLine(item);
    return (
        <>
            <header className="item-header">
                <KindIcon kind={item.kind} size={16} />
                <h1 tabIndex={-1} className="item-heading">
                    {deep ? <Link href={itemHref(item.kind, item.name)}>{item.name}</Link> : item.name}
                </h1>
                {strip ? null : <Pill tone={status.tone}>{status.word}</Pill>}
                {!item.watched ? <Badge>not watched</Badge> : null}
                <ItemFacts item={item} className="item-meta" />
                <div className="item-actions">
                    {!item.watched ? (
                        <button type="button" className="btn sm primary" onClick={watch.run} disabled={watch.busy} title="Put it back on the watchlist">
                            {watch.busy ? <Spinner size={13} /> : <IconPlus size={14} />}
                            Watch again
                        </button>
                    ) : null}
                    <button type="button" className="btn sm" onClick={check.run} disabled={check.checking} aria-busy={check.checking || undefined} title="Check this item now">
                        {check.checking ? <Spinner size={13} /> : <IconRotate size={14} />}
                        {check.checking ? "Checking…" : "Check now"}
                    </button>
                    {bundle && hasCopy ? (
                        <a className="btn sm" href={bundle} download title="Git bundle of every snapshot">
                            <IconDownload size={14} />
                            Bundle
                        </a>
                    ) : null}
                    <a className="btn sm" href={upstreamUrl(item.kind, item.name)} target="_blank" rel="noreferrer noopener">
                        <IconExternal size={14} />
                        {KIND_LABEL[item.kind]}
                    </a>
                </div>
                {/* Below about 1100 px the actions move into the same menu the phone uses. */}
                <Menu label="Item actions" items={menu} className="item-menu" />
            </header>
            <ItemFacts item={item} className="phone-facts" />
            {watch.error ? <ErrorState message={watch.error} /> : null}
        </>
    );
}

/** The phone's top bar on an item page: name, status and ⋯ in place of the breadcrumbs. */
function PhoneBar({ item, deep, onChanged }: { item: ItemSummary; deep: boolean; onChanged: () => void }) {
    const status = itemStatus(item);
    const { menu } = useItemActions(item, null, onChanged);
    const viewItems = usePageMenuItems();
    // The owner gives way first, so the repository name stays readable next to the status.
    const slash = item.name.indexOf("/");
    const barName = (
        <>
            <span className="bar-owner">{item.name.slice(0, slash + 1)}</span>
            <span className="bar-repo">{item.name.slice(slash + 1)}</span>
        </>
    );
    return (
        <>
            <h1 tabIndex={-1} className="bar-name" title={item.name}>
                {deep ? <Link href={itemHref(item.kind, item.name)}>{barName}</Link> : barName}
            </h1>
            {/* The status line right under the bar already names a takedown or a failure. */}
            {hasStatusLine(item) ? null : <Pill tone={status.tone}>{status.word}</Pill>}
            <Menu label="Item actions" items={[...viewItems, ...menu]} />
        </>
    );
}

function hasStatusLine(item: ItemSummary) {
    return item.availability === "taken_down" || item.availability === "gone" || item.consecutive_failures > 0;
}

/** The item's conditions, each a one-line strip in the slot under the header: a takedown or loss, a failing run, a force-push. */
function StatusStrips({ item, rewrite }: { item: ItemSummary; rewrite: boolean }) {
    const since = item.availability_changed_at;
    const sentence = stateSentence(item);
    const strips: ReactNode[] = [];
    if (item.availability === "taken_down" || item.availability === "gone") {
        const takenDown = item.availability === "taken_down";
        strips.push(
            <div key="state" className={takenDown ? "banner danger" : "banner gone"} role="status">
                <StatusIcon tone={takenDown ? "danger" : "gone"} size={15} />
                <span className="banner-text" title={sentence ?? undefined}>
                    <strong>{takenDown ? "Taken down" : "Gone"}</strong>
                    {" · "}
                    <ReasonText text={sentence ?? ""} />
                </span>
                {since ? (
                    <span className="banner-end muted">
                        <When at={since} />
                    </span>
                ) : null}
            </div>,
        );
    } else if (item.consecutive_failures > 0) {
        strips.push(
            <div key="state" className="banner warning" role="status">
                <StatusIcon tone="warning" size={15} />
                <span className="banner-text" title={sentence ?? undefined}>
                    <strong>{itemStatus(item).label}</strong>
                    <span className="muted">
                        {item.failing_since ? (
                            <>
                                {" · "}
                                <When at={item.failing_since} prefix="started " />
                            </>
                        ) : null}
                        {item.last_checked_at ? (
                            <>
                                {" · "}
                                <When at={item.last_checked_at} prefix="last try " />
                            </>
                        ) : null}
                        {sentence ? ` · ${sentence}` : null}
                        {item.last_success_at ? null : " · never copied"}
                    </span>
                </span>
            </div>,
        );
    }
    const rewritten = item.rewritten;
    if (rewrite && rewritten) {
        const verb = refKind(rewritten.ref) === "tag" ? "moved" : "force-pushed";
        strips.push(
            <div key="rewrite" className="banner event" role="status">
                <IconBranch size={14} />
                <span className="banner-text">
                    <strong>
                        {refName(rewritten.ref)} was {verb}
                    </strong>{" "}
                    <When at={rewritten.at} />
                </span>
                <span className="banner-end">
                    <Link className="link" href={withQuery(`${itemHref(item.kind, item.name)}/compare`, { ref: rewritten.ref, from: rewritten.from, to: rewritten.to })}>
                        Compare →
                    </Link>
                </span>
            </div>,
        );
    }
    return strips.length > 0 ? <div className="strips">{strips}</div> : null;
}

/** Before anything is known about the item: the header row, the tabs and a list, in their places. */
function ItemSkeleton({ kind, name }: { kind: Kind; name: string }) {
    return (
        <div className="item" aria-busy="true">
            <div className="item-header">
                <KindIcon kind={kind} size={16} />
                <h1 className="item-heading">{name}</h1>
                <Skeleton width={56} height={18} />
                <span className="item-meta">
                    <Skeleton width={260} />
                </span>
            </div>
            {kind === "github" ? (
                <div className="tabs">
                    <div className="tabs-inner">
                        {[44, 64, 76, 64, 66].map((width, index) => (
                            <span className="tab" key={index}>
                                <Skeleton width={width} height={12} />
                            </span>
                        ))}
                    </div>
                </div>
            ) : null}
            <div className="tab-body">
                <TabSkeleton tab="code" />
            </div>
        </div>
    );
}

function NotWatched({ kind, name }: { kind: Kind; name: string }) {
    return (
        <div className="not-found">
            <KindIcon kind={kind} size={20} />
            <h1 tabIndex={-1}>Not watched</h1>
            <p className="mono muted">{name}</p>
            <div className="not-found-actions">
                <Link className="btn primary" href={`/watchlist?add=${encodeURIComponent(`${kind}:${name}`)}`}>
                    Add to watchlist
                </Link>
                <Link className="btn" href="/">
                    Back to overview
                </Link>
            </div>
        </div>
    );
}
