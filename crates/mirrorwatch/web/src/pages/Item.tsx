import type { ReactNode } from "react";
import { itemPath, repoApi } from "../api/client";
import type { ItemDetail, Kind } from "../api/types";
import { IconDownload, IconExternal } from "../components/icons";
import { Page } from "../components/Shell";
import { Badge, Empty, ErrorState, KindIcon, LinkedText, Menu, Meta, Pill, Skeleton, SkeletonList, StatusIcon, Tabs, When } from "../components/ui";
import { formatBytes, plural } from "../lib/format";
import { Link, useLocation, withQuery } from "../lib/router";
import { itemBytes, itemHref, itemStatus, KIND_LABEL, upstreamUrl } from "../lib/status";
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
    const { params } = useLocation();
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
            <Header item={item} compact={isDeep(item.kind, rest[0] ?? "code", params)} />
            {read.error ? <ErrorState message={`Showing the last read: ${read.error}`} status={read.errorStatus} onRetry={read.reload} /> : null}
            {item.kind === "github" ? <GithubBody item={item} rest={rest} /> : <ModelBody item={item} />}
        </>,
    );
}

/** A view inside a tab, such as an open file or a commit: the header shrinks to its title line. */
function isDeep(kind: Kind, tab: string, params: URLSearchParams) {
    if (kind !== "github") return params.has("file");
    return tab === "commit" || (tab === "code" && params.has("file")) || (tab === "compare" && params.has("from")) || (tab === "commits" && params.has("path"));
}

function GithubBody({ item, rest }: { item: GithubDetail; rest: string[] }) {
    const base = itemHref("github", item.name);
    const tab = rest[0] ?? "code";
    const { params } = useLocation();
    // From a commit, Commits goes back to the list it came from, filter included.
    const commitsHref = tab === "commit" ? withQuery(`${base}/commits`, { snapshot: params.get("snapshot"), ref: params.get("ref"), path: params.get("path") }) : `${base}/commits`;
    return (
        <>
            <Tabs
                label="Repository"
                tabs={[
                    { href: base, label: "Code", current: tab === "code" },
                    { href: commitsHref, label: "Commits", current: tab === "commits" || tab === "commit" },
                    { href: `${base}/snapshots`, label: "Snapshots", count: item.snapshots.length, current: tab === "snapshots" },
                    { href: `${base}/compare`, label: "Compare", current: tab === "compare" },
                    { href: `${base}/releases`, label: "Releases", count: item.releases.length, current: tab === "releases" },
                ]}
            />
            <div className="tab-body">
                <GithubTab item={item} tab={tab} rest={rest} />
            </div>
        </>
    );
}

function GithubTab({ item, tab, rest }: { item: GithubDetail; tab: string; rest: string[] }) {
    const noCopy = item.snapshots.length === 0 && ["code", "commits", "commit", "compare"].includes(tab);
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

function Header({ item, compact }: { item: ItemDetail; compact: boolean }) {
    const status = itemStatus(item);
    const github = item.kind === "github";
    const hasCopy = item.versions > 0;
    const bundle = github ? repoApi(item.name).bundle() : null;
    const facts: ReactNode[] = [];
    if (github) {
        facts.push(plural(item.snapshots.length, "snapshot"));
        facts.push(item.releases_kept ? plural(item.files, "release file") : "releases not kept");
    } else {
        facts.push(plural(item.revisions.length, "revision"));
        facts.push(plural(item.files, "file"));
    }
    const bytes = itemBytes(item);
    if (bytes > 0) {
        facts.push(
            <span key="size" title={github ? `git ${formatBytes(item.git_bytes)} · release files ${formatBytes(item.stored_bytes)}` : "The kept files, compressed"}>
                {formatBytes(bytes)} on disk
            </span>,
        );
    }
    facts.push(item.last_success_at ? <When key="copy" at={item.last_success_at} prefix="last copy " /> : "no copy yet");

    return (
        <>
            <header className="item-header">
                <div className="item-title">
                    <KindIcon kind={item.kind} size={18} />
                    <h1 tabIndex={-1}>{item.name}</h1>
                    <Pill tone={item.watched ? status.tone : "neutral"} title={item.availability_detail ?? item.last_error ?? undefined}>
                        {status.label}
                    </Pill>
                    {!item.watched ? <Badge>not watched</Badge> : null}
                </div>
                {compact ? null : (
                    <div className="item-meta">
                        {item.note ? <p className="item-meta-note">{item.note}</p> : null}
                        <Meta>
                            {facts.map((fact, index) => (
                                <span key={index}>{fact}</span>
                            ))}
                        </Meta>
                    </div>
                )}
                <div className="item-actions">
                    <div className="desktop-only item-actions-row">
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
            {compact ? null : <StatusBanner item={item} />}
        </>
    );
}

function StatusBanner({ item }: { item: ItemDetail }) {
    const since = item.availability_changed_at;
    if (item.availability === "taken_down" || item.availability === "gone") {
        const takenDown = item.availability === "taken_down";
        return (
            <div className={takenDown ? "banner danger" : "banner gone"} role="status">
                <StatusIcon tone={takenDown ? "danger" : "gone"} size={16} />
                <Meta>
                    <span className="banner-text">{item.availability_detail ? <LinkedText text={item.availability_detail} /> : takenDown ? "Taken down upstream" : "Deleted upstream"}</span>
                    {since ? (
                        <span className="muted">
                            <When at={since} />
                        </span>
                    ) : null}
                </Meta>
            </div>
        );
    }
    if (item.consecutive_failures > 0) {
        return (
            <div className="banner warning" role="status">
                <StatusIcon tone="warning" size={16} />
                <div>
                    <strong>{item.consecutive_failures === 1 ? "The last check failed" : `${item.consecutive_failures} checks failed in a row`}</strong>
                    {item.last_checked_at ? (
                        <>
                            {" · last "}
                            <When at={item.last_checked_at} />
                        </>
                    ) : null}
                    {item.last_error ? <div className="banner-detail">{item.last_error}</div> : null}
                </div>
            </div>
        );
    }
    return null;
}

function ItemSkeleton() {
    return (
        <div aria-busy="true">
            <div className="item-header">
                <div className="item-title">
                    <Skeleton width={18} height={18} />
                    <Skeleton width={220} height={20} />
                </div>
                <p className="item-meta">
                    <Skeleton width={360} height={12} />
                </p>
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
