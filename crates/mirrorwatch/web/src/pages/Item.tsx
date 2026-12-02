import { itemPath, repoApi } from "../api/client";
import type { ItemDetail, Kind } from "../api/types";
import { IconAlertTriangle, IconBan, IconDownload, IconExternal, IconXCircle } from "../components/icons";
import { Page } from "../components/Shell";
import { ErrorRow, KindIcon, LinkedText, Pill, SkeletonRows, StatGroup, StatTile, Tabs } from "../components/ui";
import { formatAgo, formatBytes, formatCount, formatDateTime } from "../lib/format";
import { itemHref, itemStatus, KIND_LABEL, upstreamUrl } from "../lib/status";
import { useApi, useNow } from "../lib/useApi";
import { CodeTab, CommitsTab } from "./github/Code";
import { CommitPage, CompareTab } from "./github/Compare";
import { ReleasesTab } from "./github/Releases";
import { SnapshotsTab } from "./github/Snapshots";
import { RevisionsTab } from "./Model";

export type GithubDetail = Extract<ItemDetail, { kind: "github" }>;
export type ModelDetail = Extract<ItemDetail, { kind: "huggingface" }>;

/** `/items/{kind}/{owner}/{name}` and, for a repository, a tab after it. */
export function ItemPage({ kind, name, rest }: { kind: Kind; name: string; rest: string[] }) {
    const read = useApi<ItemDetail>(itemPath(kind, name));
    const item = read.data;
    const base = itemHref(kind, name);
    const tab = rest[0] ?? "";

    return (
        <Page
            title={name}
            crumbs={[{ href: "/", label: "Overview" }]}
            updatedAt={read.updatedAt}
            refreshing={read.loading}
            onRefresh={read.reload}
        >
            {item ? (
                <>
                    <Header item={item} />
                    {read.error ? <ErrorRow message={read.error} onRetry={read.reload} /> : null}
                    {item.kind === "github" ? (
                        <>
                            <Tabs
                                label="Repository"
                                tabs={[
                                    { href: base, label: "Snapshots", count: item.snapshots.length, current: tab === "" },
                                    { href: `${base}/code`, label: "Code", current: tab === "code" },
                                    { href: `${base}/commits`, label: "Commits", current: tab === "commits" || tab === "commit" },
                                    { href: `${base}/compare`, label: "Compare", current: tab === "compare" },
                                    { href: `${base}/releases`, label: "Releases", count: item.releases.length, current: tab === "releases" },
                                ]}
                            />
                            <GithubTab item={item} tab={tab} rest={rest} />
                        </>
                    ) : (
                        <RevisionsTab item={item} />
                    )}
                </>
            ) : read.error ? (
                <ErrorRow message={read.error} onRetry={read.reload} />
            ) : (
                <SkeletonRows rows={5} />
            )}
        </Page>
    );
}

function GithubTab({ item, tab, rest }: { item: GithubDetail; tab: string; rest: string[] }) {
    switch (tab) {
        case "code":
            return <CodeTab item={item} />;
        case "commits":
            return <CommitsTab item={item} />;
        case "commit":
            return <CommitPage item={item} oid={rest[1] ?? ""} />;
        case "compare":
            return <CompareTab item={item} />;
        case "releases":
            return <ReleasesTab item={item} />;
        default:
            return <SnapshotsTab item={item} />;
    }
}

function Header({ item }: { item: ItemDetail }) {
    const now = useNow();
    const status = itemStatus(item);
    const github = item.kind === "github";
    return (
        <>
            <div>
                <div className="item-head">
                    <span className="kind-icon">
                        <KindIcon kind={item.kind} size={18} />
                    </span>
                    <span className="item-name">{item.name}</span>
                    <Pill tone={status.tone}>{status.label}</Pill>
                    {!item.watched ? (
                        <Pill tone="info" dot={false}>
                            Not watched
                        </Pill>
                    ) : null}
                    <div className="actions">
                        {github ? (
                            <a className="btn sm" href={repoApi(item.name).bundle()} download>
                                <IconDownload size={13} />
                                Bundle
                            </a>
                        ) : null}
                        <a className="btn sm" href={upstreamUrl(item.kind, item.name)} target="_blank" rel="noreferrer noopener">
                            <IconExternal size={13} />
                            {KIND_LABEL[item.kind]}
                        </a>
                    </div>
                </div>
                <div className="item-sub">
                    {item.note ? <span className="muted">{item.note}</span> : null}
                    <span title={item.last_success_at ? formatDateTime(item.last_success_at) : undefined}>
                        Last copy {formatAgo(item.last_success_at, now)}
                    </span>
                    <span title={item.last_checked_at ? formatDateTime(item.last_checked_at) : undefined}>
                        Last check {formatAgo(item.last_checked_at, now)}
                    </span>
                </div>
            </div>
            <StatusNotice item={item} />
            <StatGroup label="Copies">
                <StatTile label={github ? "Snapshots" : "Revisions"} value={formatCount(item.versions)} />
                <StatTile label={github ? "Release files" : "Model files"} value={formatCount(item.files)} />
                <StatTile label="Stored" value={formatBytes(item.stored_bytes)} />
                {item.kind === "github" ? (
                    <StatTile label="Releases" value={item.releases_kept ? "Kept" : "Not kept"} sub={`${item.releases.length} seen`} />
                ) : (
                    <StatTile
                        label="Newest revision"
                        value={<span className="mono" style={{ fontSize: "var(--fs-stat)" }}>{item.revisions[0]?.revision.slice(0, 7) ?? "—"}</span>}
                        sub={item.revisions[0] ? formatAgo(item.revisions[0].first_seen_at, now) : undefined}
                    />
                )}
            </StatGroup>
        </>
    );
}

function StatusNotice({ item }: { item: ItemDetail }) {
    const now = useNow();
    const since = item.availability_changed_at;
    if (item.availability === "taken_down" || item.availability === "gone") {
        const takenDown = item.availability === "taken_down";
        return (
            <div className="notice" role="status">
                {takenDown ? <IconBan size={15} /> : <IconXCircle size={15} />}
                <div>
                    <strong>{takenDown ? "Taken down" : "Gone"}</strong>
                    {since ? <span title={formatDateTime(since)}> {formatAgo(since, now)}</span> : null}.{" "}
                    {item.availability_detail ? <LinkedText text={item.availability_detail} /> : null}
                </div>
            </div>
        );
    }
    if (item.consecutive_failures > 0) {
        return (
            <div className="notice warning" role="status">
                <IconAlertTriangle size={15} />
                <div>
                    <strong>
                        {item.consecutive_failures} {item.consecutive_failures === 1 ? "failure" : "failures in a row"}
                    </strong>
                    {item.last_error ? <div className="error-text">{item.last_error}</div> : null}
                </div>
            </div>
        );
    }
    return null;
}
