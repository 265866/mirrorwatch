import { useRef, useState, type ReactNode } from "react";
import { api, get, itemPath, repoApi } from "../api/client";
import type { ItemDetail, Kind } from "../api/types";
import { IconDownload, IconExternal, IconRotate } from "../components/icons";
import { Page } from "../components/Shell";
import { Badge, Empty, ErrorState, KindIcon, LinkedText, Menu, Meta, Pill, Skeleton, SkeletonList, Spinner, StatusIcon, Tabs, When } from "../components/ui";
import { formatBytes, plural } from "../lib/format";
import { refreshOverview } from "../lib/overviewStore";
import { Link, useLocation, withQuery } from "../lib/router";
import { itemBytes, itemHref, itemStatus, KIND_LABEL, upstreamUrl } from "../lib/status";
import { toast } from "../lib/toast";
import { useApi } from "../lib/useApi";
import { CodeTab } from "./github/Code";
import { CommitsTab } from "./github/Commits";
import { CommitPage, CompareTab } from "./github/Compare";
import { ReleasesTab } from "./github/Releases";
import { SnapshotsTab } from "./github/Snapshots";
import { ModelBody } from "./Model";

export type GithubDetail = Extract<ItemDetail, { kind: "github" }>;
export type ModelDetail = Extract<ItemDetail, { kind: "huggingface" }>;

/** `/items/{kind}/{owner}/{name}` and, for a repository, a tab after it. Code is the default tab. */
export function ItemPage({ kind, name, rest }: { kind: Kind; name: string; rest: string[] }) {
    const read = useApi<ItemDetail>(itemPath(kind, name));
    const item = read.data;
    const crumbs = [{ href: "/", label: "Overview" }];
    const page = (body: ReactNode) => (
        <Page title={name} crumbs={crumbs} updatedAt={read.updatedAt} refreshing={read.loading} onRefresh={read.reload}>
            {body}
        </Page>
    );

    if (!item) {
        if (read.errorStatus === 404) return page(<NotWatched kind={kind} name={name} />);
        if (read.error) return page(<ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />);
        return page(<ItemSkeleton />);
    }
    return page(
        <>
            <Header item={item} onChecked={read.reload} />
            {read.error ? <ErrorState message={`Showing the last read: ${read.error}`} status={read.errorStatus} onRetry={read.reload} /> : null}
            {item.kind === "github" ? <GithubBody item={item} rest={rest} /> : <ModelBody item={item} />}
        </>,
    );
}

/**
 * Checks one item now through `POST …/check`, then reads the item every second until its
 * `last_checked_at` moves, and says how it went.
 */
function useItemCheck(item: ItemDetail, onDone: () => void) {
    const [checking, setChecking] = useState(false);
    const running = useRef(false);
    const run = async () => {
        if (running.current) return;
        running.current = true;
        setChecking(true);
        const before = item.last_checked_at;
        try {
            await api.checkItem(item.kind, item.name);
            const deadline = Date.now() + 5 * 60_000;
            while (Date.now() < deadline) {
                await new Promise((resolve) => window.setTimeout(resolve, 1000));
                const after = await get<ItemDetail>(itemPath(item.kind, item.name));
                if (after.last_checked_at === before) continue;
                const status = itemStatus(after);
                const message =
                    status.tone === "ok"
                        ? `${item.name} is up · checked just now`
                        : after.consecutive_failures > 0
                          ? `${item.name} still failing${after.last_error ? `: ${after.last_error}` : ""}`
                          : `${item.name}: ${status.label.toLowerCase()}`;
                toast(message, { tone: status.tone });
                onDone();
                void refreshOverview();
                return;
            }
            toast(`${item.name}: the check is still running`, { tone: "neutral" });
        } catch (error) {
            toast(`Couldn't check ${item.name}: ${error instanceof Error ? error.message : String(error)}`, { tone: "danger" });
        } finally {
            running.current = false;
            setChecking(false);
        }
    };
    return { checking, run: () => void run() };
}

function GithubBody({ item, rest }: { item: GithubDetail; rest: string[] }) {
    const base = itemHref("github", item.name);
    const tab = rest[0] ?? "code";
    const { params } = useLocation();
    const noCopy = item.snapshots.length === 0;
    const noCopyTitle = "No copy of the code yet";
    // From a commit, Commits goes back to the list it came from, filter included.
    const commitsHref = tab === "commit" ? withQuery(`${base}/commits`, { snapshot: params.get("snapshot"), ref: params.get("ref"), path: params.get("path") }) : `${base}/commits`;
    return (
        <>
            <Tabs
                label="Repository"
                tabs={[
                    { href: base, label: "Code", current: tab === "code", disabled: noCopy ? noCopyTitle : undefined },
                    { href: commitsHref, label: "Commits", current: tab === "commits" || tab === "commit", disabled: noCopy ? noCopyTitle : undefined },
                    {
                        href: `${base}/snapshots`,
                        label: "Snapshots",
                        count: item.snapshots.length,
                        current: tab === "snapshots",
                        disabled: noCopy ? noCopyTitle : undefined,
                    },
                    { href: `${base}/compare`, label: "Compare", current: tab === "compare", disabled: noCopy ? noCopyTitle : undefined },
                    {
                        href: `${base}/releases`,
                        label: "Releases",
                        count: item.releases.length,
                        current: tab === "releases",
                        disabled: item.releases.length === 0 ? (item.releases_kept ? "No releases yet" : "Releases aren't kept") : undefined,
                    },
                ]}
            />
            <div className="tab-body">
                <GithubTab item={item} tab={tab} rest={rest} />
            </div>
        </>
    );
}

function GithubTab({ item, tab, rest }: { item: GithubDetail; tab: string; rest: string[] }) {
    const noCopy = item.snapshots.length === 0 && ["code", "commits", "commit", "compare", "snapshots"].includes(tab);
    if (noCopy) return <Empty>No copy of the code yet</Empty>;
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

/** The facts line: counts, size on disk, last copy. The same on every view, so the tabs never move. */
function facts(item: ItemDetail): ReactNode[] {
    const list: ReactNode[] = [];
    if (item.kind === "github") {
        list.push(plural(item.snapshots.length, "snapshot"));
        list.push(item.releases_kept ? plural(item.files, "release file") : "releases not kept");
        const bytes = itemBytes(item);
        if (bytes > 0) {
            list.push(
                <span key="size" title={`git ${formatBytes(item.git_bytes)} · release files ${formatBytes(item.stored_bytes)}`}>
                    {formatBytes(bytes)} on disk
                </span>,
            );
        }
    } else {
        const newest = item.revisions[0];
        list.push(plural(item.revisions.length, "revision"));
        if (newest) {
            const total = newest.files.reduce((sum, file) => sum + file.size, 0);
            list.push(plural(newest.files.length, "file"));
            list.push(
                <span key="size" title="The newest revision's files, and what every kept revision takes on disk, compressed and shared">
                    {formatBytes(total)} ({formatBytes(item.stored_bytes)} stored)
                </span>,
            );
        }
    }
    list.push(item.last_success_at ? <When key="copy" at={item.last_success_at} prefix="last copy " /> : "never copied");
    return list;
}

function Header({ item, onChecked }: { item: ItemDetail; onChecked: () => void }) {
    const status = itemStatus(item);
    const github = item.kind === "github";
    const hasCopy = item.versions > 0;
    const bundle = github ? repoApi(item.name).bundle() : null;
    const check = useItemCheck(item, onChecked);
    return (
        <>
            <header className="item-header">
                <div className="item-title">
                    <KindIcon kind={item.kind} size={18} />
                    <h1 tabIndex={-1}>{item.name}</h1>
                    <Pill tone={item.watched ? status.tone : "neutral"}>{status.label}</Pill>
                    {!item.watched ? <Badge>not watched</Badge> : null}
                </div>
                <Meta className="item-meta">
                    {item.note ? <span className="item-meta-note">{item.note}</span> : null}
                    {facts(item).map((fact, index) => (
                        <span key={index}>{fact}</span>
                    ))}
                </Meta>
                <div className="item-actions">
                    <div className="desktop-only item-actions-row">
                        <button type="button" className="btn sm" onClick={check.run} disabled={check.checking} aria-busy={check.checking || undefined} title="Check this item now">
                            {check.checking ? <Spinner size={13} /> : <IconRotate size={14} />}
                            {check.checking ? "Checking…" : "Check now"}
                        </button>
                        {bundle ? (
                            hasCopy ? (
                                <a className="btn sm" href={bundle} download title="Git bundle of every snapshot">
                                    <IconDownload size={14} />
                                    Bundle
                                </a>
                            ) : (
                                <button type="button" className="btn sm" disabled title="No copy yet">
                                    <IconDownload size={14} />
                                    Bundle
                                </button>
                            )
                        ) : null}
                        <a className="btn sm" href={upstreamUrl(item.kind, item.name)} target="_blank" rel="noreferrer noopener">
                            <IconExternal size={14} />
                            {KIND_LABEL[item.kind]}
                        </a>
                    </div>
                    <Menu
                        className="phone-only"
                        label="Item actions"
                        items={[
                            {
                                label: check.checking ? "Checking…" : "Check now",
                                icon: <IconRotate size={14} />,
                                disabled: check.checking,
                                onSelect: check.run,
                            },
                            ...(bundle
                                ? [
                                      {
                                          label: "Download bundle",
                                          icon: <IconDownload size={14} />,
                                          href: bundle,
                                          download: true,
                                          disabled: !hasCopy,
                                          title: hasCopy ? undefined : "No copy yet",
                                      },
                                  ]
                                : []),
                            {
                                label: `Open on ${KIND_LABEL[item.kind]}`,
                                icon: <IconExternal size={14} />,
                                href: upstreamUrl(item.kind, item.name),
                                external: true,
                            },
                        ]}
                    />
                </div>
            </header>
            <StatusStrip item={item} checking={check.checking} onRetry={check.run} />
        </>
    );
}

/** One line under the header on every view: the takedown with its notice, or the failure with Retry now. */
function StatusStrip({ item, checking, onRetry }: { item: ItemDetail; checking: boolean; onRetry: () => void }) {
    const since = item.availability_changed_at;
    if (item.availability === "taken_down" || item.availability === "gone") {
        const takenDown = item.availability === "taken_down";
        const text = item.availability_detail ?? (takenDown ? "Taken down upstream" : "Deleted upstream");
        return (
            <div className={takenDown ? "banner danger" : "banner gone"} role="status">
                <StatusIcon tone={takenDown ? "danger" : "gone"} size={16} />
                <span className="banner-text" title={text}>
                    <LinkedText text={text} />
                </span>
                {since ? (
                    <span className="banner-end muted">
                        <When at={since} />
                    </span>
                ) : null}
            </div>
        );
    }
    if (item.consecutive_failures > 0) {
        const count = item.consecutive_failures === 1 ? "Last check failed" : `${item.consecutive_failures} checks failed in a row`;
        return (
            <div className="banner warning" role="status">
                <StatusIcon tone="warning" size={16} />
                <span className="banner-text" title={item.last_error ?? undefined}>
                    <strong>{count}</strong>
                    {item.last_error ? <span className="muted"> · {item.last_error}</span> : null}
                </span>
                <span className="banner-end">
                    {item.last_checked_at ? (
                        <span className="muted hide-phone">
                            <When at={item.last_checked_at} />
                        </span>
                    ) : null}
                    <button type="button" className="btn sm" onClick={onRetry} disabled={checking} aria-busy={checking || undefined}>
                        {checking ? <Spinner size={13} /> : <IconRotate size={14} />}
                        {checking ? "Checking…" : "Retry now"}
                    </button>
                </span>
            </div>
        );
    }
    return null;
}

function ItemSkeleton() {
    return (
        <div aria-busy="true" className="delayed">
            <div className="item-header">
                <div className="item-title">
                    <Skeleton width={18} height={18} />
                    <Skeleton width={220} height={20} />
                </div>
                <div className="item-meta">
                    <Skeleton width={360} height={12} />
                </div>
            </div>
            <div className="tabs">
                <div className="tabs-inner">
                    {[44, 64, 76, 64, 66].map((width, index) => (
                        <span className="tab" key={index}>
                            <Skeleton width={width} height={12} />
                        </span>
                    ))}
                </div>
            </div>
            <div className="tab-body">
                <div className="list">
                    <SkeletonList rows={8} />
                </div>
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
