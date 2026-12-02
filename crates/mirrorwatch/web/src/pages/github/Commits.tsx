import type { ReactNode } from "react";
import { repoApi } from "../../api/client";
import type { Commit, Log } from "../../api/types";
import { IconChevronLeft, IconChevronRight, IconX } from "../../components/icons";
import { Empty, ErrorState, Meta, SkeletonList } from "../../components/ui";
import { formatFull, formatWhen, shortOid } from "../../lib/format";
import { hrefWithParams, Link, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { useApi, useNow } from "../../lib/useApi";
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
    const base = itemHref("github", item.name);

    return (
        <>
            <div className="toolbar">
                <Pickers item={item} selection={selection} resetOnChange={["skip"]} />
                {path ? (
                    <span className="filter-chip">
                        <span className="faint">History of</span>
                        <span className="mono">{path}</span>
                        <Link className="btn icon sm ghost" href={hrefWithParams({ path: null, skip: null })} aria-label="Show every commit" title="Show every commit">
                            <IconX size={13} />
                        </Link>
                    </span>
                ) : null}
            </div>
            {selection.error ? <ErrorState message={selection.error} status={selection.errorStatus} onRetry={selection.retry} /> : null}
            <section className="list commit-list" aria-label="Commits" aria-busy={(!page && !log.error) || undefined}>
                {log.error && !page ? (
                    <ErrorState message={log.error} status={log.errorStatus} onRetry={log.reload} />
                ) : !page ? (
                    selection.error ? null : <SkeletonList rows={10} />
                ) : page.commits.length === 0 ? (
                    <Empty>{path ? `No commits changed ${path}` : "No commits"}</Empty>
                ) : (
                    page.commits.map((commit) => (
                        <CommitRow
                            key={commit.oid}
                            commit={commit}
                            href={withQuery(`${base}/commit/${commit.oid}`, { snapshot: params.get("snapshot"), ref: params.get("ref"), path })}
                        />
                    ))
                )}
            </section>
            {page && (skip > 0 || page.more) ? (
                <nav className="pager" aria-label="Pages">
                    <span className="num faint">
                        {skip + 1}–{skip + page.commits.length}
                    </span>
                    <PageLink enabled={skip > 0} href={hrefWithParams({ skip: Math.max(0, skip - PAGE) || null })}>
                        <IconChevronLeft size={14} />
                        Newer
                    </PageLink>
                    <PageLink enabled={page.more} href={hrefWithParams({ skip: skip + page.commits.length })}>
                        Older
                        <IconChevronRight size={14} />
                    </PageLink>
                </nav>
            ) : null}
        </>
    );
}

function PageLink({ enabled, href, children }: { enabled: boolean; href: string; children: ReactNode }) {
    if (!enabled) {
        return (
            <button type="button" className="btn sm" disabled>
                {children}
            </button>
        );
    }
    return (
        <Link className="btn sm" href={href} scroll="top">
            {children}
        </Link>
    );
}

export function CommitRow({ commit, href, badge }: { commit: Commit; href: string; badge?: ReactNode }) {
    const now = useNow();
    return (
        <Link className="list-row commit-row" href={href} data-row>
            <span className="commit-text">
                <span className="commit-subject">
                    <span className="commit-subject-text">{commit.subject}</span>
                    {badge}
                </span>
                <Meta className="commit-meta">
                    <span>{commit.author}</span>
                    <span className="hash">{shortOid(commit.oid)}</span>
                    <span className="phone-inline">{formatWhen(commit.authored_at, now)}</span>
                </Meta>
            </span>
            <time className="commit-when hide-phone" dateTime={commit.authored_at} title={formatFull(commit.authored_at)}>
                {formatWhen(commit.authored_at, now)}
            </time>
        </Link>
    );
}
