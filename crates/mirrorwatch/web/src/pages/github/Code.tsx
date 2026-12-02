import { useCallback, useEffect, useRef, useState } from "react";
import { repoApi } from "../../api/client";
import type { BlobView, Log, TreeEntry } from "../../api/types";
import { FileView, type LineRange } from "../../components/LazyDiff";
import { FileRow } from "../../components/DownloadRow";
import { IconDownload, IconExternal, IconFile, IconFolder, IconHistory, IconSubmodule } from "../../components/icons";
import { CopyButton, ErrorState, isShortcut, Skeleton, SkeletonList, When } from "../../components/ui";
import { baseName, formatBytes, formatCount, refName, shortOid } from "../../lib/format";
import { hrefWithParams, Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { useApi } from "../../lib/useApi";
import type { GithubDetail } from "../Item";
import { usePageMenu } from "../../lib/pageMenu";
import { Pickers, useSelection } from "./selection";

function parent(path: string) {
    return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

/** `#L42` or `#L40-L45` as a line range. */
function parseHash(hash: string): LineRange | null {
    const match = /^#L(\d+)(?:-L?(\d+))?$/.exec(hash);
    if (!match?.[1]) return null;
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    return { start: Math.min(start, end), end: Math.max(start, end) };
}

function hashFor(range: LineRange | null) {
    if (!range) return "";
    return range.start === range.end ? `#L${range.start}` : `#L${range.start}-L${range.end}`;
}

/** Keeps the selected lines in the URL's hash without adding a history entry per click. */
function useLineHash(): [LineRange | null, (range: LineRange | null) => void] {
    const [range, setRange] = useState(() => parseHash(window.location.hash));
    useEffect(() => {
        const onHash = () => setRange(parseHash(window.location.hash));
        window.addEventListener("hashchange", onHash);
        return () => window.removeEventListener("hashchange", onHash);
    }, []);
    const update = useCallback((next: LineRange | null) => {
        setRange(next);
        const url = window.location.pathname + window.location.search + hashFor(next);
        window.history.replaceState(window.history.state, "", url);
    }, []);
    return [range, update];
}

interface Notice {
    href: string;
    text: string;
}

export function CodeTab({ item }: { item: GithubDetail }) {
    const selection = useSelection(item);
    const { pathname, params } = useLocation();
    const file = params.get("file");
    const path = file ? parent(file) : (params.get("path") ?? "");
    const repo = repoApi(item.name);
    const [notice, setNotice] = useState<Notice | null>(null);
    const here = pathname + window.location.search;
    const anchor = useRef<HTMLDivElement>(null);

    // Opening a folder or file from far down a listing brings the toolbar back into view.
    useEffect(() => {
        const top = anchor.current ? anchor.current.getBoundingClientRect().top + window.scrollY - 48 : 0;
        if (window.scrollY > top && !window.location.hash) window.scrollTo(0, Math.max(0, top));
    }, [path, file]);

    // `y` pins the URL to the commit, as GitHub does, so a link keeps showing this exact code.
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (!isShortcut(event) || event.key !== "y" || !selection.oid || selection.pinned) return;
            navigate(hrefWithParams({ oid: selection.oid, ref: null, snapshot: null }) + window.location.hash, { replace: true });
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [selection.oid, selection.pinned]);

    const hrefWith = (patch: Record<string, string | null>) => {
        const query: Record<string, string | null> = {};
        for (const key of ["snapshot", "ref", "oid"]) query[key] = params.get(key);
        return withQuery(pathname, { ...query, ...patch });
    };
    const dirHref = (dir: string) => hrefWith({ path: dir || null, file: null });

    // A path the selected ref doesn't have: step up to the nearest folder it does have.
    const onMissing = useCallback(
        (missing: string) => {
            const up = parent(missing);
            const where = selection.pinned && selection.oid ? shortOid(selection.oid) : selection.ref ? refName(selection.ref.ref) : "this snapshot";
            const to = hrefWithParams({ path: up || null, file: null });
            setNotice((previous) => ({ href: to, text: previous && previous.href === here ? previous.text : `${missing} isn't in ${where}` }));
            navigate(to, { replace: true });
        },
        [selection.pinned, selection.oid, selection.ref, here],
    );

    const repoName = item.name.split("/")[1] ?? item.name;
    const historyHref = withQuery(`${itemHref("github", item.name)}/commits`, {
        snapshot: params.get("snapshot"),
        ref: params.get("ref"),
        oid: params.get("oid"),
        path: file ?? (path || null),
    });

    // On a phone, .tar.gz and the folder's History live in the ⋯ menu; an open file's bar keeps
    // History as an icon and moves Raw to the menu.
    const archive = selection.oid ? repo.archive(selection.oid) : null;
    const rawHref = file && selection.oid ? `${repo.raw(selection.oid, file)}&inline=1` : null;
    usePageMenu(
        [
            rawHref ? { label: "Raw", icon: <IconExternal size={14} />, href: rawHref, external: true } : { label: "History", icon: <IconHistory size={14} />, href: historyHref },
            { label: ".tar.gz", icon: <IconDownload size={14} />, href: archive ?? undefined, download: true, disabled: !archive },
        ],
        `${historyHref}|${archive ?? ""}|${rawHref ?? ""}`,
    );

    return (
        <div ref={anchor} className={file ? "tab-stack file-open" : "tab-stack"}>
            <div className="toolbar">
                <Pickers item={item} selection={selection} />
                {file ? null : <Breadcrumbs repo={repoName} path={path} dirHref={dirHref} />}
                <div className="toolbar-end hide-phone">
                    {file ? null : (
                        <Link className="btn sm" href={historyHref} title={`Commits that changed ${path || "the repository"}`}>
                            <IconHistory size={14} />
                            History
                        </Link>
                    )}
                    {selection.oid ? (
                        <a className="btn sm" href={repo.archive(selection.oid)} download title={`The code at ${shortOid(selection.oid)} as .tar.gz`}>
                            <IconDownload size={14} />
                            .tar.gz
                        </a>
                    ) : (
                        <button type="button" className="btn sm" disabled>
                            <IconDownload size={14} />
                            .tar.gz
                        </button>
                    )}
                </div>
            </div>
            {notice && notice.href === here ? <p className="notice-line">{notice.text}</p> : null}
            {selection.error ? <ErrorState message={selection.error} status={selection.errorStatus} onRetry={selection.retry} /> : null}
            <div className="code-card">
                {selection.oid ? (
                    file ? (
                        <Blob name={item.name} repoName={repoName} oid={selection.oid} path={file} onMissing={onMissing} historyHref={historyHref} dirHref={dirHref} />
                    ) : (
                        <>
                            <LastCommit name={item.name} oid={selection.oid} path={path} />
                            <Tree name={item.name} oid={selection.oid} path={path} hrefWith={hrefWith} onMissing={onMissing} />
                        </>
                    )
                ) : selection.error ? null : (
                    <>
                        <div className="last-commit">
                            <Skeleton width="40%" />
                        </div>
                        <SkeletonList rows={8} />
                    </>
                )}
            </div>
        </div>
    );
}

function Breadcrumbs({ repo, path, dirHref }: { repo: string; path: string; dirHref: (dir: string) => string }) {
    const parts = path ? path.split("/") : [];
    return (
        <nav className={parts.length === 0 ? "path-crumbs mono hide-phone" : "path-crumbs mono"} aria-label="Path">
            {parts.length === 0 ? <span className="path-current">{repo}</span> : <Link href={dirHref("")}>{repo}</Link>}
            {parts.map((part, index) => {
                const dir = parts.slice(0, index + 1).join("/");
                const last = index === parts.length - 1;
                return (
                    <span key={dir} className="path-part">
                        <span className="path-sep">/</span>
                        {last ? <span className="path-current">{part}</span> : <Link href={dirHref(dir)}>{part}</Link>}
                    </span>
                );
            })}
            {path ? <CopyButton value={path} label="Copy path" /> : null}
        </nav>
    );
}

function LastCommit({ name, oid, path }: { name: string; oid: string; path: string }) {
    const log = useApi<Log>(repoApi(name).log(oid, 0, path || null));
    const commit = log.data?.commits[0];
    if (log.error) return null;
    if (!commit) {
        return (
            <div className="last-commit" aria-busy={log.loading || undefined}>
                <Skeleton width={160} />
                <Skeleton width={80} className="end" />
            </div>
        );
    }
    return (
        <Link className="last-commit" href={`${itemHref("github", name)}/commit/${commit.oid}`}>
            <span className="last-commit-author">{commit.author}</span>
            <span className="last-commit-subject">{commit.subject}</span>
            <span className="last-commit-end">
                <span className="hash">{shortOid(commit.oid)}</span>
                <When at={commit.authored_at} />
            </span>
        </Link>
    );
}

function Tree({
    name,
    oid,
    path,
    hrefWith,
    onMissing,
}: {
    name: string;
    oid: string;
    path: string;
    hrefWith: (patch: Record<string, string | null>) => string;
    onMissing: (path: string) => void;
}) {
    const tree = useApi<TreeEntry[]>(repoApi(name).tree(oid, path));
    useEffect(() => {
        if (tree.errorStatus === 404 && path) onMissing(path);
    }, [tree.errorStatus, path, onMissing]);
    if (tree.error && !tree.data) return <ErrorState message={tree.error} status={tree.errorStatus} onRetry={tree.reload} />;
    if (!tree.data) return <SkeletonList rows={8} />;
    const entries = [...tree.data].sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name));
    return (
        <div className="file-list">
            {path ? (
                <FileRow icon={<IconFolder size={15} className="icon folder" />} name=".." href={hrefWith({ path: parent(path) || null, file: null })} title="Parent folder" />
            ) : null}
            {entries.length === 0 ? <p className="empty">Empty folder</p> : null}
            {entries.map((entry) =>
                entry.type === "commit" ? (
                    <FileRow key={entry.path} icon={<IconSubmodule size={15} />} name={entry.name} size="submodule" />
                ) : (
                    <FileRow
                        key={entry.path}
                        icon={entry.type === "tree" ? <IconFolder size={15} className="icon folder" /> : <IconFile size={15} />}
                        name={entry.name}
                        href={entry.type === "tree" ? hrefWith({ path: entry.path, file: null }) : hrefWith({ path: null, file: entry.path })}
                        size={entry.size !== null ? formatBytes(entry.size) : ""}
                    />
                ),
            )}
        </div>
    );
}

/** The file's folders as links, then its name; the repository's own name only on a wide screen. */
function FilePath({ repo, path, dirHref }: { repo: string; path: string; dirHref: (dir: string) => string }) {
    const parts = path.split("/");
    const name = parts.pop() ?? path;
    return (
        <span className="file-path mono" title={path}>
            <span className="file-path-dirs">
                <Link className="file-path-root" href={dirHref("")}>
                    {repo}
                </Link>
                <span className="file-path-sep file-path-root">/</span>
                {parts.map((part, index) => {
                    const dir = parts.slice(0, index + 1).join("/");
                    return (
                        <span key={dir} className="file-path-part">
                            <Link href={dirHref(dir)}>{part}</Link>
                            <span className="file-path-sep">/</span>
                        </span>
                    );
                })}
            </span>
            <span className="file-path-name">{name}</span>
        </span>
    );
}

/** The commit that last changed the file, inline in the file bar: who, what, which and when. */
function FileCommit({ name, oid, path }: { name: string; oid: string; path: string }) {
    const log = useApi<Log>(repoApi(name).log(oid, 0, path));
    const commit = log.data?.commits[0];
    if (!commit) return <span className="file-commit">{log.error ? null : <Skeleton width={220} />}</span>;
    return (
        <Link className="file-commit" href={`${itemHref("github", name)}/commit/${commit.oid}`} title={`${commit.subject} · ${commit.author}`}>
            <span className="file-commit-author">{commit.author}</span>
            <span className="file-commit-subject">{commit.subject}</span>
            <span className="hash">{shortOid(commit.oid)}</span>
            <When at={commit.authored_at} />
        </Link>
    );
}

function Blob({
    name,
    repoName,
    oid,
    path,
    onMissing,
    historyHref,
    dirHref,
}: {
    name: string;
    repoName: string;
    oid: string;
    path: string;
    onMissing: (path: string) => void;
    historyHref: string;
    dirHref: (dir: string) => string;
}) {
    const blob = useApi<BlobView>(repoApi(name).blob(oid, path));
    const [lines, setLines] = useLineHash();
    useEffect(() => {
        if (blob.errorStatus === 404) onMissing(path);
    }, [blob.errorStatus, path, onMissing]);
    const view = blob.data;
    const fileName = baseName(path);
    const lineCount = view?.text ? view.text.split("\n").length - (view.text.endsWith("\n") ? 1 : 0) : null;
    return (
        <div className="blob">
            <div className="file-bar">
                <IconFile size={15} />
                <FilePath repo={repoName} path={path} dirHref={dirHref} />
                <CopyButton value={path} label="Copy path" />
                <span className="file-bar-meta">
                    {view ? formatBytes(view.size) : null}
                    {lineCount !== null ? ` · ${formatCount(lineCount)} ${lineCount === 1 ? "line" : "lines"}` : null}
                </span>
                <FileCommit name={name} oid={oid} path={path} />
                <span className="file-bar-end">
                    <Link className="btn sm" href={historyHref} title={`Commits that changed ${path}`} aria-label="History">
                        <IconHistory size={14} />
                        <span className="hide-phone">History</span>
                    </Link>
                    <a className="btn sm hide-phone" href={`${repoApi(name).raw(oid, path)}&inline=1`} target="_blank" rel="noreferrer noopener" title={`${fileName} as plain text in a new tab`}>
                        <IconExternal size={14} />
                        Raw
                    </a>
                    <a className="btn sm" href={repoApi(name).raw(oid, path)} download={fileName} title={`Download ${fileName}`}>
                        <IconDownload size={14} />
                        Download
                    </a>
                </span>
            </div>
            {blob.error && !view ? (
                <ErrorState message={blob.error} status={blob.errorStatus} onRetry={blob.reload} />
            ) : !view ? (
                <SkeletonList rows={12} meta={false} />
            ) : view.binary || view.text === null ? (
                <p className="empty">Binary file · {formatBytes(view.size)}</p>
            ) : (
                <>
                    <FileView name={view.path} contents={view.text} selected={lines} onSelect={setLines} size={view.size} partial={view.truncated} downloadHref={repoApi(name).raw(oid, path)} />
                </>
            )}
        </div>
    );
}
