import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { repoApi } from "../../api/client";
import type { BlobView, Log, TreeEntry } from "../../api/types";
import { FileView, type LineRange } from "../../components/LazyDiff";
import { FileRow } from "../../components/DownloadRow";
import { IconDownload, IconExternal, IconFile, IconFolder, IconHistory, IconSubmodule } from "../../components/icons";
import { CodeSkeleton, CopyButton, ErrorState, isShortcut, Skeleton, SkeletonList, When } from "../../components/ui";
import { baseName, formatBytes, formatCount, refName, shortOid } from "../../lib/format";
import { hrefWithParams, Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { prefetch, useApi, type Read } from "../../lib/useApi";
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

/** What the code card shows: a folder's entries or a file, with the commit it was read at. */
type Shown = { kind: "tree"; oid: string; path: string; data: TreeEntry[] } | { kind: "blob"; oid: string; path: string; data: BlobView };

/**
 * The folder or file the URL names, and what to show for it. Until its first answer arrives, the
 * last one shown stays on screen (`stale`), so opening a folder or file never blanks the card.
 */
function useCodeView(name: string, oid: string | null, path: string, file: string | null) {
    const repo = repoApi(name);
    const tree = useApi<TreeEntry[]>(oid && !file ? repo.tree(oid, path) : null);
    const blob = useApi<BlobView>(oid && file ? repo.blob(oid, file) : null);
    const read: Read<TreeEntry[]> | Read<BlobView> = file ? blob : tree;
    const current: Shown | null = !oid ? null : file ? (blob.data ? { kind: "blob", oid, path: file, data: blob.data } : null) : tree.data ? { kind: "tree", oid, path, data: tree.data } : null;
    const [kept, setKept] = useState<Shown | null>(null);
    if (current && (current.data !== kept?.data || current.path !== kept.path || current.oid !== kept.oid)) setKept(current);
    // A 404 steps up to the nearest folder (`onMissing`), so it keeps the last view rather than flash an error.
    const missing = read.errorStatus === 404 && (file !== null || path !== "");
    const failed = read.error !== null && !read.data && !missing;
    const shown = current ?? (failed ? null : kept);
    return { read, shown, stale: current === null && shown !== null, failed, missing };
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

    // Opening a folder focuses its first entry; opening a file focuses its code. The first view of the tab keeps the page's own focus.
    const firstView = useRef(true);
    useEffect(() => {
        if (firstView.current) {
            firstView.current = false;
            return;
        }
        let frame = 0;
        let tries = 0;
        const attempt = () => {
            const target = file
                ? document.querySelector<HTMLElement>(`.blob[data-file="${CSS.escape(file)}"] .blob-body`)
                : [...document.querySelectorAll<HTMLElement>(`.file-list[data-path="${CSS.escape(path)}"] .file-name`)].find((link) => link.textContent !== "..");
            if (target) target.focus({ preventScroll: true });
            else if (tries++ < 180) frame = requestAnimationFrame(attempt);
        };
        frame = requestAnimationFrame(attempt);
        return () => cancelAnimationFrame(frame);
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

    const view = useCodeView(item.name, selection.oid, path, file);
    useEffect(() => {
        if (view.missing) onMissing(file ?? path);
    }, [view.missing, file, path, onMissing]);
    // The commit line of the folder or file being opened is read alongside it, so it is there when the view switches.
    const logPath = file ?? (path || null);
    useEffect(() => {
        if (selection.oid) prefetch(repoApi(item.name).log(selection.oid, 0, logPath));
    }, [item.name, selection.oid, logPath]);

    const repoName = item.name.split("/")[1] ?? item.name;
    const historyHref = withQuery(`${itemHref("github", item.name)}/commits`, {
        snapshot: params.get("snapshot"),
        ref: params.get("ref"),
        oid: params.get("oid"),
        path: file ?? (path || null),
    });

    // On a phone, .tar.gz and the folder's History live in the ⋯ menu; an open file's bar keeps
    // a labelled History and moves Raw to the menu.
    const archive = selection.oid ? repo.archive(selection.oid) : null;
    const rawHref = file && selection.oid ? `${repo.raw(selection.oid, file)}&inline=1` : null;
    usePageMenu(
        [
            rawHref ? { label: "Raw", icon: <IconExternal size={14} />, href: rawHref, external: true } : { label: "History", icon: <IconHistory size={14} />, href: historyHref },
            { label: ".tar.gz", icon: <IconDownload size={14} />, href: archive ?? undefined, download: true, disabled: !archive },
        ],
        `${historyHref}|${archive ?? ""}|${rawHref ?? ""}`,
    );

    const { shown } = view;
    // Until the opened file arrives, the folder still shows, with its phone layout.
    const fileOpen = shown ? shown.kind === "blob" : file !== null;
    let body: ReactNode;
    if (!selection.oid) {
        body = selection.error ? null : (
            <>
                <div className="last-commit">
                    <Skeleton width="40%" />
                </div>
                <SkeletonList rows={8} />
            </>
        );
    } else if (shown?.kind === "blob") {
        body = <Blob name={item.name} oid={shown.oid} path={shown.path} view={shown.data} historyHref={historyHref} />;
    } else if (shown) {
        body = (
            <>
                <LastCommit name={item.name} oid={shown.oid} path={shown.path} />
                <Tree entries={shown.data} path={shown.path} hrefWith={hrefWith} />
            </>
        );
    } else if (file) {
        body = <Blob name={item.name} oid={selection.oid} path={file} view={null} historyHref={historyHref} error={view.failed ? view.read : undefined} />;
    } else {
        body = (
            <>
                <LastCommit name={item.name} oid={selection.oid} path={path} />
                {view.failed && view.read.error ? <ErrorState message={view.read.error} status={view.read.errorStatus} onRetry={view.read.reload} /> : <SkeletonList rows={8} />}
            </>
        );
    }

    return (
        <div ref={anchor} className={fileOpen ? "tab-stack file-open" : "tab-stack"}>
            <div className="toolbar">
                <Pickers item={item} selection={selection} />
                <Breadcrumbs repo={repoName} path={file ?? path} dirHref={dirHref} copy={!file} />
                <div className="toolbar-end hide-phone">
                    <Link className="btn sm" href={historyHref} title={`Commits that changed ${file ?? (path || "the repository")}`}>
                        <IconHistory size={14} />
                        History
                    </Link>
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
            <div className={view.stale ? "code-card stale" : "code-card"} aria-busy={view.stale || undefined}>
                {view.stale ? <span className="code-progress" aria-hidden="true" /> : null}
                {body}
            </div>
        </div>
    );
}

/** The folders as links, then the current folder or file; the copy button only for a folder, since an open file has its own. */
function Breadcrumbs({ repo, path, dirHref, copy }: { repo: string; path: string; dirHref: (dir: string) => string; copy: boolean }) {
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
            {path && copy ? <CopyButton value={path} label="Copy path" /> : null}
        </nav>
    );
}

/** The last value that wasn't null, so a line keeps its old text while the next one loads. */
function useLastValue<T>(value: T | null | undefined): T | null {
    const [last, setLast] = useState<T | null>(value ?? null);
    if (value != null && value !== last) setLast(value);
    return value ?? last;
}

function LastCommit({ name, oid, path }: { name: string; oid: string; path: string }) {
    const log = useApi<Log>(repoApi(name).log(oid, 0, path || null));
    const latest = log.data?.commits[0];
    const commit = useLastValue(latest);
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
        <Link className="last-commit" href={`${itemHref("github", name)}/commit/${commit.oid}`} aria-busy={latest === undefined || undefined}>
            <span className="last-commit-author">{commit.author}</span>
            <span className="last-commit-subject">{commit.subject}</span>
            <span className="last-commit-end">
                <span className="hash">{shortOid(commit.oid)}</span>
                <When at={commit.authored_at} />
            </span>
        </Link>
    );
}

function Tree({ entries: unsorted, path, hrefWith }: { entries: TreeEntry[]; path: string; hrefWith: (patch: Record<string, string | null>) => string }) {
    const entries = [...unsorted].sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name));
    return (
        <div className="file-list" data-path={path}>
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

/** The commit that last changed the file, the file bar's second line: who, what, which and when. */
function FileCommit({ name, oid, path }: { name: string; oid: string; path: string }) {
    const log = useApi<Log>(repoApi(name).log(oid, 0, path));
    const latest = log.data?.commits[0];
    const commit = useLastValue(latest);
    if (!commit) return <span className="file-commit">{log.error ? null : <Skeleton width={260} />}</span>;
    return (
        <Link className="file-commit" href={`${itemHref("github", name)}/commit/${commit.oid}`} title={`${commit.subject} · ${commit.author}`} aria-busy={latest === undefined || undefined}>
            <span className="file-commit-author">{commit.author}</span>
            <span className="file-commit-subject">{commit.subject}</span>
            <span className="hash">{shortOid(commit.oid)}</span>
            <When at={commit.authored_at} />
        </Link>
    );
}

/** An open file: its bar, then its code. `view` is null while the first read is on its way, or failed with `error`. */
function Blob({
    name,
    oid,
    path,
    view,
    historyHref,
    error,
}: {
    name: string;
    oid: string;
    path: string;
    view: BlobView | null;
    historyHref: string;
    error?: Pick<Read<unknown>, "error" | "errorStatus" | "reload">;
}) {
    const [lines, setLines] = useLineHash();
    const fileName = baseName(path);
    const dir = parent(path);
    const lineCount = view?.text ? view.text.split("\n").length - (view.text.endsWith("\n") ? 1 : 0) : null;
    return (
        <div className="blob" data-file={path}>
            {/* Row 1: the file and its actions. Row 2: the commit that last changed it. The path and History are in the toolbar above, except on a phone. */}
            <div className="file-bar">
                <div className="file-bar-row">
                    <IconFile size={15} />
                    <span className="file-bar-name mono" title={path}>
                        {dir ? <span className="file-bar-dir">{dir}/</span> : null}
                        {fileName}
                    </span>
                    <CopyButton value={path} label="Copy path" />
                    <span className="file-bar-meta">
                        {view ? formatBytes(view.size) : null}
                        {lineCount !== null ? ` · ${formatCount(lineCount)} ${lineCount === 1 ? "line" : "lines"}` : null}
                    </span>
                    <span className="file-bar-end">
                        <Link className="btn sm phone-only" href={historyHref} title={`Commits that changed ${path}`}>
                            <IconHistory size={14} />
                            History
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
                <FileCommit name={name} oid={oid} path={path} />
            </div>
            {error?.error ? (
                <ErrorState message={error.error} status={error.errorStatus} onRetry={error.reload} />
            ) : !view ? (
                <CodeSkeleton />
            ) : view.binary || view.text === null ? (
                <p className="empty">Binary file · {formatBytes(view.size)}</p>
            ) : (
                <div className="blob-body" tabIndex={-1} aria-label={`Code of ${fileName}`}>
                    <FileView name={view.path} contents={view.text} selected={lines} onSelect={setLines} size={view.size} partial={view.truncated} downloadHref={repoApi(name).raw(oid, path)} />
                </div>
            )}
        </div>
    );
}
