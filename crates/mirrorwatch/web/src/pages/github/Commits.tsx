import { Badge, DataTable, EmptyState, ErrorState, IconButton, IconX, Pagination, RelativeTime, Section, type TableColumn } from "pergola";
import { repoApi } from "../../api/client";
import type { Commit, Log } from "../../api/types";
import { shortOid } from "../../lib/format";
import { hrefWithParams, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { retryOf, useApi } from "../../lib/useApi";
import type { GithubDetail } from "../Item";
import { Pickers, useSelection } from "./selection";

const PAGE = 50;

export function CommitsTab({ item }: { item: GithubDetail }) {
    const selection = useSelection(item);
    const { params } = useLocation();
    const path = params.get("path");
    const skip = Math.max(0, Number(params.get("skip") ?? 0) || 0);
    const log = useApi<Log>(selection.oid ? repoApi(item.name).log(selection.oid, skip, path) : null);
    const page = log.data;
    return (
        <>
            <div className="toolbar">
                <Pickers item={item} selection={selection} resetOnChange={["skip"]} />
                {path ? (
                    <span className="path-filter">
                        <Badge mono title={`Commits that changed ${path}`}>
                            History of {path}
                        </Badge>
                        <IconButton size="sm" label="Show every commit" icon={<IconX size={13} />} href={hrefWithParams({ path: null, skip: null })} />
                    </span>
                ) : null}
            </div>
            {selection.error ? <ErrorState error={selection.error} onRetry={selection.retry} /> : null}
            {selection.error && !page ? null : (
                <Section aria-label="Commits">
                    <CommitTable
                        label="Commits"
                        commits={page?.commits ?? []}
                        hrefOf={(commit) => withQuery(`${itemHref("github", item.name)}/commit/${commit.oid}`, { snapshot: params.get("snapshot"), ref: params.get("ref"), path })}
                        loading={!page && !log.error}
                        error={page ? null : log.error}
                        onRetry={retryOf(log)}
                        empty={path ? `No commits changed ${path}` : "No commits"}
                    />
                </Section>
            )}
            {page && (skip > 0 || page.more) ? (
                <Pagination
                    label="Pages"
                    range={`${skip + 1}–${skip + page.commits.length}`}
                    newer={skip > 0 ? { href: hrefWithParams({ skip: Math.max(0, skip - PAGE) || null }) } : null}
                    older={page.more ? { href: hrefWithParams({ skip: skip + page.commits.length }) } : null}
                />
            ) : null}
        </>
    );
}

const COLUMNS: TableColumn<Commit>[] = [
    { id: "subject", header: "Subject", width: "4fr", cell: (commit) => commit.subject, card: { line: 1 } },
    { id: "author", header: "Author", kind: "muted", width: "116px", cell: (commit) => commit.author, card: { line: 2 } },
    { id: "commit", header: "Commit", kind: "code", width: "64px", cell: (commit) => shortOid(commit.oid), card: { line: 2, side: "end" } },
    { id: "date", header: "Date", kind: "muted", width: "76px", cell: (commit) => <RelativeTime at={commit.authored_at} />, card: { line: 1, side: "end" } },
];

const rowKey = (commit: Commit) => commit.oid;

/** One line per commit: the subject, which opens it, then who, which and when. */
export function CommitTable({ label, commits, hrefOf, loading, error, onRetry, empty }: { label: string; commits: readonly Commit[]; hrefOf: (commit: Commit) => string; loading?: boolean; error?: string | null; onRetry?: () => void; empty?: string }) {
    return (
        <DataTable
            label={label}
            columns={COLUMNS}
            rows={commits}
            rowKey={rowKey}
            rowState={(commit) => ({ href: hrefOf(commit) })}
            loading={loading}
            loadingRows={10}
            error={error}
            onRetry={onRetry}
            empty={empty ? <EmptyState look="line" title={empty} /> : undefined}
        />
    );
}
