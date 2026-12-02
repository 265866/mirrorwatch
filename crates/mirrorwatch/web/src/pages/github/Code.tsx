import type { ReactNode } from "react";
import { repoApi } from "../../api/client";
import type { BlobView, Log, RefState, TreeEntry } from "../../api/types";
import { FileView } from "../../components/LazyDiff";
import { IconDownload, IconFile, IconFolder, IconSubmodule } from "../../components/icons";
import { ErrorRow, Section, SkeletonRows } from "../../components/ui";
import { formatAgo, formatBytes, formatDateTime, refKind, refName, shortOid } from "../../lib/format";
import { Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { useApi, useNow } from "../../lib/useApi";
import type { GithubDetail } from "../Item";

/** The branch most repositories open on, when the URL names none. */
function defaultRef(refs: RefState[], preferred: string | null) {
    for (const name of [preferred, "refs/heads/main", "refs/heads/master"]) {
        const found = refs.find((ref) => ref.ref === name);
        if (found) return found;
    }
    return refs.find((ref) => refKind(ref.ref) === "branch") ?? refs[0] ?? null;
}

interface Selection {
    snapshot: string;
    refs: RefState[] | null;
    ref: RefState | null;
    /** The commit to read: the URL's `oid`, or the selected ref's. */
    oid: string | null;
    error: string | null;
    /** Reads the refs again; absent when reading again can't clear the error. */
    retry?: () => void;
}

/** Reads the snapshot, ref and commit the URL selects, shared by Code and Commits. */
function useSelection(item: GithubDetail): Selection {
    const { params } = useLocation();
    const snapshot = params.get("snapshot") ?? item.snapshots[0]?.name ?? "";
    const oidParam = params.get("oid");
    const refs = useApi<RefState[]>(item.snapshots.length > 0 ? repoApi(item.name).refs(snapshot || undefined) : null);
    const refParam = params.get("ref");
    const ref = refs.data ? (refs.data.find((entry) => entry.ref === refParam) ?? (refParam ? null : defaultRef(refs.data, item.default_branch))) : null;
    return {
        snapshot,
        refs: refs.data,
        ref,
        oid: oidParam ?? ref?.oid ?? null,
        error: refs.error ?? (refs.data && refParam && !ref && !oidParam ? `${refName(refParam)} isn't in this snapshot` : null),
        retry: refs.error ? refs.reload : undefined,
    };
}

function setParams(patch: Record<string, string | number | null>) {
    const url = new URL(window.location.href);
    for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === "") url.searchParams.delete(key);
        else url.searchParams.set(key, String(value));
    }
    navigate(url.pathname + url.search);
}

function Pickers({ item, selection }: { item: GithubDetail; selection: Selection }) {
    const branches = selection.refs?.filter((ref) => refKind(ref.ref) !== "tag") ?? [];
    const tags = selection.refs?.filter((ref) => refKind(ref.ref) === "tag") ?? [];
    const { params } = useLocation();
    const pinned = params.get("oid");
    const refParam = params.get("ref");
    const value = pinned ? "" : (selection.ref?.ref ?? "");
    return (
        <>
            <label className="field">
                <span className="field-label">Snapshot</span>
                <select
                    className="select"
                    value={selection.snapshot}
                    onChange={(event) => setParams({ snapshot: event.target.value, oid: null, path: null, file: null, skip: null })}
                >
                    {item.snapshots.map((snapshot, index) => (
                        <option key={snapshot.name} value={snapshot.name}>
                            {formatDateTime(snapshot.taken_at)}
                            {index === 0 ? " · newest" : ""}
                        </option>
                    ))}
                </select>
            </label>
            <label className="field">
                <span className="field-label">Branch or tag</span>
                <select
                    className="select"
                    value={value}
                    onChange={(event) => setParams({ ref: event.target.value, oid: null, path: null, file: null, skip: null })}
                    disabled={!selection.refs}
                >
                    {/* Without an option for "", the select would show the first ref while selecting none. */}
                    {value === "" ? <option value="">{pinned ? shortOid(pinned) : refParam ? refName(refParam) : "—"}</option> : null}
                    {branches.length > 0 ? (
                        <optgroup label="Branches">
                            {branches.map((ref) => (
                                <option key={ref.ref} value={ref.ref}>
                                    {refName(ref.ref)} · {shortOid(ref.oid)}
                                </option>
                            ))}
                        </optgroup>
                    ) : null}
                    {tags.length > 0 ? (
                        <optgroup label="Tags">
                            {tags.map((ref) => (
                                <option key={ref.ref} value={ref.ref}>
                                    {refName(ref.ref)} · {shortOid(ref.oid)}
                                </option>
                            ))}
                        </optgroup>
                    ) : null}
                </select>
            </label>
        </>
    );
}

function Breadcrumbs({ path, onDir }: { path: string; onDir: (dir: string) => string }) {
    const parts = path ? path.split("/") : [];
    return (
        <nav className="breadcrumbs" aria-label="Path">
            <Link href={onDir("")}>root</Link>
            {parts.map((part, index) => {
                const dir = parts.slice(0, index + 1).join("/");
                const last = index === parts.length - 1;
                return (
                    <span key={dir} style={{ display: "contents" }}>
                        <span className="sep">/</span>
                        {last ? <span>{part}</span> : <Link href={onDir(dir)}>{part}</Link>}
                    </span>
                );
            })}
        </nav>
    );
}

export function CodeTab({ item }: { item: GithubDetail }) {
    const selection = useSelection(item);
    const { pathname, params } = useLocation();
    const path = params.get("path") ?? "";
    const file = params.get("file");
    const repo = repoApi(item.name);
    const hrefWith = (patch: Record<string, string | null>) => {
        const query: Record<string, string | null> = {};
        for (const key of ["snapshot", "ref", "oid"]) query[key] = params.get(key);
        return withQuery(pathname, { ...query, ...patch });
    };

    if (item.snapshots.length === 0) return <p className="card empty">No snapshots yet</p>;
    return (
        <>
            <div className="toolbar">
                <Pickers item={item} selection={selection} />
                {selection.oid ? (
                    <div className="end">
                        <Link
                            className="btn"
                            href={withQuery(`${itemHref("github", item.name)}/commits`, {
                                snapshot: params.get("snapshot"),
                                ref: params.get("ref"),
                                oid: params.get("oid"),
                            })}
                        >
                            History
                        </Link>
                        <a className="btn" href={repo.archive(selection.oid)} download>
                            <IconDownload size={13} />
                            .tar.gz
                        </a>
                    </div>
                ) : null}
            </div>
            {selection.error ? <ErrorRow message={selection.error} onRetry={selection.retry} /> : null}
            {selection.oid ? (
                file ? (
                    <Blob
                        name={item.name}
                        oid={selection.oid}
                        path={file}
                        crumbs={<Breadcrumbs path={file} onDir={(dir) => hrefWith({ path: dir, file: null })} />}
                    />
                ) : (
                    <Tree
                        name={item.name}
                        oid={selection.oid}
                        path={path}
                        hrefWith={hrefWith}
                        crumbs={<Breadcrumbs path={path} onDir={(dir) => hrefWith({ path: dir, file: null })} />}
                    />
                )
            ) : selection.error ? null : (
                <SkeletonRows rows={6} />
            )}
        </>
    );
}

function Tree({
    name,
    oid,
    path,
    hrefWith,
    crumbs,
}: {
    name: string;
    oid: string;
    path: string;
    hrefWith: (patch: Record<string, string | null>) => string;
    crumbs: ReactNode;
}) {
    const tree = useApi<TreeEntry[]>(repoApi(name).tree(oid, path));
    const entries = tree.data
        ? [...tree.data].sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name))
        : null;
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return (
        <Section title={crumbs} caption={<span className="mono">{shortOid(oid)}</span>} loading={tree.loading} error={tree.error} onRetry={tree.reload}>
            {entries ? (
                <table className="table">
                    <tbody>
                        {path ? (
                            <tr className="tree-row">
                                <td colSpan={2}>
                                    <Link href={hrefWith({ path: parent || null, file: null })}>
                                        <IconFolder size={14} />
                                        <span>..</span>
                                    </Link>
                                </td>
                            </tr>
                        ) : null}
                        {entries.map((entry) => (
                            <tr className="tree-row" key={entry.path}>
                                <td>
                                    {entry.type === "commit" ? (
                                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                                            <IconSubmodule size={14} />
                                            <span className="muted">{entry.name}</span>
                                        </span>
                                    ) : (
                                        <Link
                                            href={
                                                entry.type === "tree"
                                                    ? hrefWith({ path: entry.path, file: null })
                                                    : hrefWith({ path: null, file: entry.path })
                                            }
                                        >
                                            {entry.type === "tree" ? <IconFolder size={14} /> : <IconFile size={14} />}
                                            <span>{entry.name}</span>
                                        </Link>
                                    )}
                                </td>
                                <td className="numeric muted">
                                    {entry.type === "commit" ? "submodule" : entry.size !== null ? formatBytes(entry.size) : ""}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            ) : null}
        </Section>
    );
}

function Blob({ name, oid, path, crumbs }: { name: string; oid: string; path: string; crumbs: ReactNode }) {
    const blob = useApi<BlobView>(repoApi(name).blob(oid, path));
    const view = blob.data;
    const fileName = path.split("/").pop() ?? path;
    return (
        <Section
            title={crumbs}
            caption={view ? formatBytes(view.size) : undefined}
            action={
                <a className="btn sm" href={repoApi(name).raw(oid, path)} download={fileName}>
                    <IconDownload size={12} />
                    Raw
                </a>
            }
            loading={blob.loading}
            error={blob.error}
            onRetry={blob.reload}
        >
            {view ? (
                view.binary || view.text === null ? (
                    <p className="empty">Binary file</p>
                ) : (
                    <>
                        {view.truncated ? <p className="empty tone-warning">Cut at 1 MiB</p> : null}
                        <FileView name={view.path} contents={view.text} />
                    </>
                )
            ) : null}
        </Section>
    );
}

/** A relative time that ticks without re-rendering the table around it. */
function Ago({ at }: { at: string }) {
    const now = useNow();
    return <>{formatAgo(at, now)}</>;
}

export function CommitsTab({ item }: { item: GithubDetail }) {
    const selection = useSelection(item);
    const { params } = useLocation();
    const skip = Math.max(0, Number(params.get("skip") ?? 0) || 0);
    const log = useApi<Log>(selection.oid ? repoApi(item.name).log(selection.oid, skip) : null);
    const base = itemHref("github", item.name);
    const page = log.data;

    if (item.snapshots.length === 0) return <p className="card empty">No snapshots yet</p>;
    return (
        <>
            <div className="toolbar">
                <Pickers item={item} selection={selection} />
            </div>
            {selection.error ? <ErrorRow message={selection.error} onRetry={selection.retry} /> : null}
            <Section
                title="Commits"
                caption={params.get("oid") ? shortOid(selection.oid ?? "") : selection.ref ? refName(selection.ref.ref) : undefined}
                loading={log.loading || (!selection.oid && !selection.error)}
                error={log.error}
                onRetry={log.reload}
            >
                {page ? (
                    <>
                        <div className="table-scroll">
                            <table className="table">
                                <tbody>
                                    {page.commits.map((commit) => (
                                        <tr key={commit.oid}>
                                            <td className="wrap" style={{ width: "100%" }}>
                                                <Link className="commit-subject" href={`${base}/commit/${commit.oid}`}>
                                                    {commit.subject}
                                                </Link>
                                            </td>
                                            <td className="muted hide-narrow">{commit.author}</td>
                                            <td className="muted" title={formatDateTime(commit.authored_at)}>
                                                <Ago at={commit.authored_at} />
                                            </td>
                                            <td className="mono muted">{shortOid(commit.oid)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                        {skip > 0 || page.more ? (
                            <div className="pager">
                                <button
                                    type="button"
                                    className="btn sm"
                                    disabled={skip === 0}
                                    onClick={() => setParams({ skip: Math.max(0, skip - 50) || null })}
                                >
                                    Newer
                                </button>
                                <span className="num">
                                    {skip + 1}–{skip + page.commits.length}
                                </span>
                                <button
                                    type="button"
                                    className="btn sm"
                                    disabled={!page.more}
                                    onClick={() => setParams({ skip: skip + page.commits.length })}
                                >
                                    Older
                                </button>
                            </div>
                        ) : null}
                    </>
                ) : null}
            </Section>
        </>
    );
}
