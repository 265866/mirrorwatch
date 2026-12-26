import { Breadcrumbs, CopyButton, EmptyState, ErrorState, formatBytes, formatCount, IconDownload, IconExternalLink, LinkButton, List, ListRow, Menu, RelativeTime, Skeleton, useShortcuts } from "pergola";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { repoApi } from "../../api/client";
import type { BlobView, Log, TreeEntry } from "../../api/types";
import { CodeSkeleton } from "../../components/CodeSkeleton";
import { IconFile, IconFolder, IconHistory, IconSubmodule } from "../../components/icons";
import { FileView, type LineRange } from "../../components/LazyDiff";
import { baseName, refName, shortOid } from "../../lib/format";
import { hrefWithParams, Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { scrollUnderSticky, stickyHeight } from "../../lib/sticky";
import { prefetch, type Read, retryOf, useApi } from "../../lib/useApi";
import type { GithubDetail } from "../Item";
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
        const toolbar = anchor.current;
        if (toolbar && toolbar.getBoundingClientRect().top < stickyHeight() && window.scrollY > 0 && !window.location.hash) scrollUnderSticky(toolbar);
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
                : [...document.querySelectorAll<HTMLElement>(`.tree[data-path="${CSS.escape(path)}"] a`)].find((link) => link.textContent !== "..");
            if (target) target.focus({ preventScroll: true });
            else if (tries++ < 180) frame = requestAnimationFrame(attempt);
        };
        frame = requestAnimationFrame(attempt);
        return () => cancelAnimationFrame(frame);
    }, [path, file]);

    // `y` pins the URL to the commit, as GitHub does, so a link keeps showing this exact code.
    const pin = () => navigate(hrefWithParams({ oid: selection.oid, ref: null, snapshot: null }) + window.location.hash, { replace: true });
    useShortcuts([{ keys: "y", label: "Pin the code view to its commit", run: pin }], selection.oid !== null && !selection.pinned);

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

    const archive = selection.oid ? repo.archive(selection.oid) : undefined;
    const { shown } = view;
    let body: ReactNode;
    if (!selection.oid) {
        body = selection.error ? null : <Placeholder />;
    } else if (shown?.kind === "blob") {
        body = <Blob name={item.name} oid={shown.oid} path={shown.path} view={shown.data} />;
    } else if (shown) {
        body = (
            <>
                <LastCommit name={item.name} oid={shown.oid} path={shown.path} />
                <Tree entries={shown.data} path={shown.path} hrefWith={hrefWith} />
            </>
        );
    } else if (file) {
        body = <Blob name={item.name} oid={selection.oid} path={file} view={null} failure={view.failed ? view.read : undefined} />;
    } else {
        body = (
            <>
                <LastCommit name={item.name} oid={selection.oid} path={path} />
                {view.failed && view.read.error ? <ErrorState error={view.read.error} onRetry={retryOf(view.read)} /> : <Placeholder />}
            </>
        );
    }

    const target = file ?? path;
    const parts = target ? target.split("/") : [];
    return (
        <div ref={anchor} className="stack-tight">
            <div className="toolbar">
                <Pickers item={item} selection={selection} />
                {/* A phone keeps one row: the pickers, and the rest in a menu. */}
                <span className="phone-only">
                    <Menu
                        label="Code actions"
                        items={[
                            ...(file && selection.oid ? [{ id: "raw", label: "Raw", icon: <IconExternalLink size={14} />, href: `${repo.raw(selection.oid, file)}&inline=1`, external: true }] : []),
                            { id: "history", label: "History", icon: <IconHistory size={14} />, href: historyHref },
                            { id: "archive", label: ".tar.gz", icon: <IconDownload size={14} />, ...(archive ? { href: archive, download: true } : { disabledReason: "No commit is open" }) },
                        ]}
                    />
                </span>
                <div className="toolbar-end">
                    <LinkButton size="sm" icon={<IconHistory size={14} />} href={historyHref} title={`Commits that changed ${target || "the repository"}`}>
                        History
                    </LinkButton>
                    <LinkButton size="sm" icon={<IconDownload size={14} />} href={archive ?? ""} download disabled={!archive} title={selection.oid ? `The code at ${shortOid(selection.oid)} as .tar.gz` : undefined}>
                        .tar.gz
                    </LinkButton>
                </div>
            </div>
            {target ? <Breadcrumbs look="path" copy={target} items={[{ label: repoName, href: dirHref("") }, ...parts.map((label, index) => (index === parts.length - 1 ? { label } : { label, href: dirHref(parts.slice(0, index + 1).join("/")) }))]} /> : null}
            {notice && notice.href === here ? (
                <p className="muted" role="status">
                    {notice.text}
                </p>
            ) : null}
            {selection.error ? <ErrorState error={selection.error} onRetry={selection.retry} /> : null}
            {body ? (
                <div className="panel code-panel" data-stale={view.stale || undefined} aria-busy={view.stale || undefined}>
                    {body}
                </div>
            ) : null}
        </div>
    );
}

function Placeholder() {
    return (
        <div className="padded" aria-busy="true">
            <Skeleton lines={8} />
        </div>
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
            <div className="commit-line" aria-busy={log.loading || undefined}>
                <Skeleton width={240} />
            </div>
        );
    }
    return (
        <Link className="commit-line" href={`${itemHref("github", name)}/commit/${commit.oid}`} aria-busy={latest === undefined || undefined}>
            <strong>{commit.author}</strong>
            <span className="commit-line-subject" title={commit.subject}>
                {commit.subject}
            </span>
            <span className="mono">{shortOid(commit.oid)}</span>
            <RelativeTime at={commit.authored_at} />
        </Link>
    );
}

function Tree({ entries: unsorted, path, hrefWith }: { entries: TreeEntry[]; path: string; hrefWith: (patch: Record<string, string | null>) => string }) {
    const entries = [...unsorted].sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name));
    return (
        <div className="tree" data-path={path}>
            <List label={path || "Files"}>
                {path ? <ListRow start={<IconFolder size={15} />} title=".." href={hrefWith({ path: parent(path) || null, file: null })} /> : null}
                {entries.map((entry) => {
                    if (entry.type === "commit") return <ListRow key={entry.path} start={<IconSubmodule size={15} />} title={entry.name} end="submodule" muted />;
                    const folder = entry.type === "tree";
                    return (
                        <ListRow
                            key={entry.path}
                            start={folder ? <IconFolder size={15} /> : <IconFile size={15} />}
                            title={entry.name}
                            href={folder ? hrefWith({ path: entry.path, file: null }) : hrefWith({ path: null, file: entry.path })}
                            end={entry.size === null ? undefined : formatBytes(entry.size)}
                        />
                    );
                })}
            </List>
            {entries.length === 0 ? <EmptyState look="line" title="Empty folder" /> : null}
        </div>
    );
}

/** An open file: its bar, the commit that last changed it, then its code. `view` is null while the first read is on its way, or failed. */
function Blob({ name, oid, path, view, failure }: { name: string; oid: string; path: string; view: BlobView | null; failure?: Pick<Read<unknown>, "error" | "errorStatus" | "reload"> }) {
    const [lines, setLines] = useLineHash();
    const fileName = baseName(path);
    const lineCount = view?.text ? view.text.split("\n").length - (view.text.endsWith("\n") ? 1 : 0) : null;
    const raw = repoApi(name).raw(oid, path);
    return (
        <div className="blob" data-file={path}>
            <div className="file-bar">
                <IconFile size={15} />
                <span className="file-bar-name" title={path}>
                    {fileName}
                </span>
                <span className="faint file-bar-facts">
                    {view ? formatBytes(view.size) : null}
                    {lineCount !== null ? ` · ${formatCount(lineCount, "line")}` : null}
                </span>
                <span className="file-bar-end">
                    <span className="desktop-only">
                        <LinkButton size="sm" icon={<IconExternalLink size={14} />} href={`${raw}&inline=1`} target="_blank" rel="noreferrer noopener" title={`${fileName} as plain text in a new tab`}>
                            Raw
                        </LinkButton>
                    </span>
                    <LinkButton size="sm" icon={<IconDownload size={14} />} href={raw} download={fileName} title={`Download ${fileName}`}>
                        Download
                    </LinkButton>
                </span>
            </div>
            <LastCommit name={name} oid={oid} path={path} />
            {failure?.error ? (
                <ErrorState error={failure.error} onRetry={retryOf(failure)} />
            ) : !view ? (
                <CodeSkeleton />
            ) : view.binary || view.text === null ? (
                <EmptyState look="line" title={`Binary file · ${formatBytes(view.size)}`} />
            ) : (
                <div className="blob-body" tabIndex={-1} aria-label={`Code of ${fileName}`}>
                    <FileView name={view.path} contents={view.text} selected={lines} onSelect={setLines} size={view.size} partial={view.truncated} downloadHref={raw} />
                </div>
            )}
        </div>
    );
}
