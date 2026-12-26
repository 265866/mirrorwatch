import {
    Badge,
    Callout,
    dismissToast,
    EmptyState,
    ErrorState,
    IconCircleX,
    IconDownload,
    IconPlus,
    IconRefresh,
    LinkButton,
    MetaRow,
    Page,
    type PageAction,
    RelativeTime,
    Skeleton,
    type TabItem,
    Tabs,
    useShortcuts,
} from "pergola";
import { useEffect, type ReactNode } from "react";
import { api, get, repoApi } from "../api/client";
import type { ItemDetail, ItemSummary, Kind } from "../api/types";
import { CodeSkeleton } from "../components/CodeSkeleton";
import { IconBranch } from "../components/icons";
import { ReasonText, stateSentence } from "../components/StateReason";
import { ItemStatus, KindIcon } from "../components/status";
import { checkNow, useIsChecking } from "../lib/checks";
import { prefetch, retryOf, useRead } from "../lib/data";
import { refKind, refName, shortOid } from "../lib/format";
import { overview } from "../lib/overview";
import { Link, navigate, useLocation, withQuery } from "../lib/router";
import { isOpen } from "../lib/session";
import { itemHref, itemStatus, KIND_LABEL, upstreamUrl } from "../lib/status";
import { toastItem } from "../lib/toast";
import { entryKey, useWork, watch } from "../lib/watches";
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
    const read = useRead(api.item(kind, name));
    const items = overview.use().data?.items;
    const { params } = useLocation();
    const detail = read.data;
    const known = items?.find((entry) => entry.kind === kind && entry.name === name) ?? null;
    const summary: ItemSummary | null = detail ?? known;
    // Once the overview names the repository's newest snapshot, its refs are read alongside the item.
    const newest = kind === "github" ? known?.newest_snapshot : null;
    useEffect(() => {
        if (newest) prefetch(repoApi(name).refs(newest));
    }, [newest, name]);
    // A toast about this item, such as a pass that names it, is done once the item is open.
    useEffect(() => dismissToast({ about: `${kind}:${name}` }), [kind, name]);
    const deep = deepView(kind, rest, params);
    const crumbs = deep ? [{ href: "/", label: "Overview" }, { href: itemHref(kind, name), label: name }] : [{ href: "/", label: "Overview" }];
    // A commit opened from a compare has a step back to that compare.
    const from = params.get("from");
    const to = params.get("to");
    if (rest[0] === "commit" && from && to) {
        const ref = params.get("ref");
        crumbs.push({ href: withQuery(`${itemHref(kind, name)}/compare`, { ref, from, to }), label: `compare ${ref ? `${refName(ref)} ` : ""}${shortOid(from)}…${shortOid(to)}` });
    }
    const strip = { title: deep ?? name, crumbs, back: deep ? { href: itemHref(kind, name), label: name } : { href: "/", label: "Overview" }, updatedAt: read.updatedAt, refreshing: read.loading, onRefresh: read.reload };

    if (!summary && read.errorStatus === 404) {
        return (
            <Page
                {...strip}
                headline={
                    <EmptyState
                        look="page"
                        icon={<KindIcon kind={kind} size={20} />}
                        title="Not watched"
                        action={
                            <>
                                <LinkButton variant="primary" href={`/watchlist?add=${encodeURIComponent(`${kind}:${name}`)}`}>
                                    Add to watchlist
                                </LinkButton>
                                <LinkButton href="/">Back to overview</LinkButton>
                            </>
                        }
                    >
                        {name}
                    </EmptyState>
                }
            />
        );
    }
    if (!summary) {
        return (
            <Page {...strip} heading={name} icon={<KindIcon kind={kind} size={18} />}>
                {read.error ? <ErrorState error={read.error} onRetry={retryOf(read)} /> : <TabSkeleton file={false} />}
            </Page>
        );
    }
    return <KnownItem strip={strip} deep={deep !== null} item={summary} detail={detail} error={read.error} onRetry={retryOf(read)} rest={rest} />;
}

type Strip = Pick<Parameters<typeof Page>[0], "title" | "crumbs" | "back" | "updatedAt" | "refreshing" | "onRefresh">;

/** The header paints from the overview's copy of the item. `detail` is what the page itself reads. */
function KnownItem({ strip, deep, item, detail, error, onRetry, rest }: { strip: Strip; deep: boolean; item: ItemSummary; detail: ItemDetail | null; error: string | null; onRetry?: () => void; rest: string[] }) {
    const { actions, error: watchError } = useItemActions(item);
    const tabs = useRepositoryTabs(item, detail?.kind === "github" ? detail : null, rest[0] ?? "code");
    const facts = item.note || item.last_success_at || !hasStatusLine(item);
    return (
        <Page
            {...strip}
            refreshError={error}
            heading={deep ? <Link href={itemHref(item.kind, item.name)}>{item.name}</Link> : item.name}
            icon={<KindIcon kind={item.kind} size={18} />}
            // A callout already states a takedown or a failure.
            status={
                hasStatusLine(item) && item.watched ? null : (
                    <>
                        {hasStatusLine(item) ? null : <ItemStatus item={item} />} {item.watched ? null : <Badge>not watched</Badge>}
                    </>
                )
            }
            meta={
                facts ? (
                    <MetaRow>
                        {item.note}
                        <RelativeTime at={item.last_success_at} prefix="last copy" fallback="never copied" />
                    </MetaRow>
                ) : null
            }
            actions={actions}
            tabs={tabs}
        >
            {watchError ? <ErrorState look="line" title="Couldn't watch it again" error={watchError} /> : null}
            {/* Every condition, the same on every tab. Compare has its own summary of a force-push. */}
            <Conditions item={item} rewrite={item.kind === "github" && rest[0] !== "compare"} />
            {error ? <ErrorState look="line" title={detail ? "Showing the last read" : undefined} error={error} onRetry={onRetry} /> : null}
            {detail?.kind === "huggingface" ? (
                <ModelBody item={detail} />
            ) : detail ? (
                <GithubTab item={detail} tab={rest[0] ?? "code"} rest={rest} />
            ) : error ? null : (
                <TabSkeleton file={item.kind === "github" && strip.title !== item.name} />
            )}
        </Page>
    );
}

/** Puts an item back on the watchlist with the note and the releases setting the service has for it. */
function useWatchAgain(item: ItemSummary) {
    const { kind, name } = item;
    const { moving, failed } = useWork().get(entryKey(item)) ?? {};
    const run = async () => {
        const here = window.location.pathname;
        const compose = async () => {
            const now = await get(api.item(kind, name));
            return { kind, name, note: now.note, releases: now.kind === "github" && now.releases_kept };
        };
        const isWatched = await watch(item, compose, () => isOpen(here));
        if (isWatched) toastItem({ label: item.name }, "Watched again", "ok", `${item.kind}:${item.name}`);
    };
    return { busy: moving === "adding", error: item.watched ? null : (failed ?? null), run: () => void run() };
}

/** Code, Commits and Compare keep the snapshot and ref on screen. From a commit, Commits goes back to its list, filter included. */
function useRepositoryTabs(summary: ItemSummary, item: GithubDetail | null, tab: string): ReactNode {
    const { params } = useLocation();
    const base = itemHref("github", summary.name);
    const state = { snapshot: params.get("snapshot"), ref: params.get("ref") };
    const noCopy = summary.versions === 0 ? "No copy yet" : undefined;
    // Before the item arrives, the overview's file count already says whether there are any.
    const noReleases = item ? item.releases.length === 0 : summary.files === 0;
    const current = tab === "commit" ? "commits" : tab;
    const all: TabItem[] = [
        { id: "code", label: "Code", href: withQuery(base, state), disabledReason: noCopy },
        { id: "commits", label: "Commits", href: withQuery(`${base}/commits`, tab === "commit" ? { ...state, path: params.get("path") } : state), disabledReason: noCopy },
        { id: "snapshots", label: "Snapshots", count: summary.versions, href: `${base}/snapshots`, disabledReason: noCopy },
        { id: "compare", label: "Compare", href: withQuery(`${base}/compare`, { ref: params.get("ref") }), disabledReason: noCopy },
        { id: "releases", label: "Releases", count: item?.releases.length, href: `${base}/releases`, disabledReason: noReleases ? (item && !item.releases_kept ? "Releases are off" : "No releases yet") : undefined },
    ];
    // The open tab is never blocked: its own page says what is missing.
    const tabs = all.map((one) => (one.id === current ? { ...one, disabledReason: undefined } : one));
    const github = summary.kind === "github";
    const step = (by: number) => {
        const usable = tabs.filter((one) => one.disabledReason === undefined);
        const next = usable[(usable.findIndex((one) => one.id === current) + by + usable.length) % usable.length];
        if (next?.href && next.id !== current) navigate(next.href, { scroll: "keep" });
    };
    useShortcuts(
        [
            { keys: "[", label: "Previous tab", run: () => step(-1) },
            { keys: "]", label: "Next tab", run: () => step(1) },
        ],
        github,
    );
    if (!github) return null;
    return (
        <Tabs
            sticky
            label="Repository"
            tabs={tabs}
            current={current}
            stuckLead={
                <>
                    {summary.name} <ItemStatus item={summary} />
                </>
            }
        />
    );
}

/** The shape of a tab while the item is read: a list or, for an open file, code. */
function TabSkeleton({ file }: { file: boolean }) {
    return <div aria-busy="true">{file ? <CodeSkeleton /> : <Skeleton lines={8} />}</div>;
}

function GithubTab({ item, tab, rest }: { item: GithubDetail; tab: string; rest: string[] }) {
    const noCopy = item.snapshots.length === 0 && ["code", "commits", "commit", "compare", "snapshots"].includes(tab);
    if (noCopy) return <EmptyState title="No copy yet" />;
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
                <EmptyState
                    title="No such tab"
                    action={
                        <LinkButton size="sm" href={itemHref("github", item.name)}>
                            Code
                        </LinkButton>
                    }
                />
            );
    }
}

/** Check now is always in the same place. On a phone everything but Watch again is in the page's menu. */
function useItemActions(item: ItemSummary) {
    const isChecking = useIsChecking(item.key);
    const again = useWatchAgain(item);
    const actions: PageAction[] = [];
    if (!item.watched) actions.push({ id: "watch", label: "Watch again", icon: <IconPlus size={14} />, primary: true, busy: again.busy, onSelect: again.run });
    actions.push({ id: "check", label: isChecking ? "Checking…" : "Check now", icon: <IconRefresh size={14} />, keep: true, busy: isChecking, onSelect: () => void checkNow(item) });
    if (item.kind === "github" && item.versions > 0) actions.push({ id: "bundle", label: "Git bundle", icon: <IconDownload size={14} />, href: repoApi(item.name).bundle(), download: true });
    actions.push({ id: "upstream", label: `Open on ${KIND_LABEL[item.kind]}`, href: upstreamUrl(item.kind, item.name), external: true });
    return { actions, error: again.error };
}

function hasStatusLine(item: ItemSummary) {
    return item.availability === "taken_down" || item.availability === "gone" || item.consecutive_failures > 0;
}

/** The item's conditions, one line each: a takedown or loss, a failing run, a force-push. */
function Conditions({ item, rewrite }: { item: ItemSummary; rewrite: boolean }) {
    const sentence = stateSentence(item);
    const lines: ReactNode[] = [];
    if (item.availability === "taken_down" || item.availability === "gone") {
        const takenDown = item.availability === "taken_down";
        lines.push(
            <Callout
                key="state"
                look="line"
                announce="soon"
                tone={takenDown ? "danger" : "neutral"}
                icon={takenDown ? undefined : <IconCircleX style={{ color: "var(--gone)" }} />}
                title={takenDown ? "Taken down" : "Gone"}
                action={item.availability_changed_at ? <RelativeTime at={item.availability_changed_at} /> : null}
            >
                <ReasonText text={sentence ?? ""} />
            </Callout>,
        );
    } else if (item.consecutive_failures > 0) {
        lines.push(
            <Callout key="state" look="line" announce="soon" tone="warning" title={itemStatus(item).label}>
                <MetaRow>
                    {item.failing_since ? <RelativeTime at={item.failing_since} prefix="started" /> : null}
                    {item.last_checked_at ? <RelativeTime at={item.last_checked_at} prefix="last try" /> : null}
                    {sentence}
                </MetaRow>
            </Callout>,
        );
    }
    const rewritten = item.rewritten;
    if (rewrite && rewritten) {
        lines.push(
            <Callout
                key="rewrite"
                look="line"
                announce="soon"
                tone="warning"
                icon={<IconBranch size={16} />}
                title={`${refName(rewritten.ref)} was ${refKind(rewritten.ref) === "tag" ? "moved" : "force-pushed"}`}
                action={
                    <LinkButton variant="link" href={withQuery(`${itemHref(item.kind, item.name)}/compare`, { ref: rewritten.ref, from: rewritten.from, to: rewritten.to })}>
                        Compare →
                    </LinkButton>
                }
            >
                <RelativeTime at={rewritten.at} />
            </Callout>,
        );
    }
    return lines.length > 0 ? <div className="stack-tight">{lines}</div> : null;
}
