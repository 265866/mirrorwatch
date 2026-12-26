import { getFiletypeFromFileName, getSharedHighlighter, hydratePartialDiff, i18n, parsePatchFiles, type FileDiffLoadedFiles, type FileDiffMetadata, type SelectedLineRange } from "@pierre/diffs";
import { File, FileDiff, MultiFileDiff } from "@pierre/diffs/react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { formatBytes, formatCount, plural } from "../lib/format";
import { useTheme } from "../lib/theme";
import { Link } from "../lib/router";
import { MissingScript } from "./ReloadBoundary";
import { IconChevronRight, IconFile } from "./icons";
import { Badge } from "./ui";

export interface LineRange {
    start: number;
    end: number;
}

const THEMES = { dark: "pierre-dark", light: "pierre-light" } as const;

// Shown only for the moment before a file's full text arrives and gives the exact count.
i18n.set({ messages: { unknownUnmodifiedLines: "Unmodified lines below" } });

// The page's own surface behind the code. A removed or added line gets a faint tint (about 6% of
// red or green), so a deleted file never reads as a red wall; the strong color is kept for its
// number and its − or + mark.
const LINE_TINT_CSS = `
:host {
    --diffs-light-bg: var(--raised);
    --diffs-dark-bg: var(--raised);
}
[data-line][data-line-type^="change-"],
[data-no-newline][data-line-type^="change-"] {
    --mix-light: 95%;
    --mix-dark: 94%;
}
[data-column-number][data-line-type^="change-"] {
    --mix-light: 76%;
    --mix-dark: 70%;
}
`;

// Below this width code and diff lines wrap, so a change isn't cut off at the right edge.
const NARROW = window.matchMedia("(max-width: 600px)");

function useNarrow() {
    return useSyncExternalStore(
        (listener) => {
            NARROW.addEventListener("change", listener);
            return () => NARROW.removeEventListener("change", listener);
        },
        () => NARROW.matches,
    );
}

function useCodeOptions() {
    const theme = useTheme();
    const narrow = useNarrow();
    return useMemo(() => ({ theme: THEMES, themeType: theme, overflow: narrow ? "wrap" : "scroll", unsafeCSS: LINE_TINT_CSS }) as const, [theme, narrow]);
}

/**
 * Fails the view when the highlighter's own scripts can't load, for the boundary around it to show.
 * The library only logs that and leaves the view unfinished. It shares this load with the view.
 * `before` is the name a renamed file had, whose lines are in that name's language.
 */
function useHighlighter(name: string, wanted: boolean, before = name) {
    const [, fail] = useState<undefined>();
    useEffect(() => {
        if (!wanted) return;
        let live = true;
        getSharedHighlighter({ themes: Object.values(THEMES), langs: [getFiletypeFromFileName(before), getFiletypeFromFileName(name)] }).catch((error: unknown) => {
            // A failed import is a TypeError; anything else is the library's to handle.
            if (live && error instanceof TypeError)
                fail(() => {
                    throw new MissingScript("the highlighter didn't load", { cause: error });
                });
        });
        return () => {
            live = false;
        };
    }, [name, wanted, before]);
}

// Building the highlighted DOM blocks the main thread: 330 ms for a 250 KB file, over a second
// at 1 MB. Moving Shiki to @pierre/diffs' worker pool left the same freeze, so past this a file
// shows its first part as plain lines, with the whole file a download away.
const HIGHLIGHT_MAX = 128_000;

/** "Showing first 128 kB of 900 kB · Download full file". */
export function TruncatedNote({ shown, total, downloadHref }: { shown: number; total: number; downloadHref?: string }) {
    return (
        <p className="notice-line">
            Showing first {formatBytes(shown)} of {formatBytes(total)}
            {downloadHref ? (
                <>
                    {" · "}
                    <a className="link" href={downloadHref} download>
                        Download full file
                    </a>
                </>
            ) : null}
        </p>
    );
}

/** Scrolls the first selected line into view, below the sticky tabs and file bar. */
function scrollToLine(host: HTMLElement | null, line: number) {
    const root = host?.querySelector("diffs-container")?.shadowRoot ?? host?.shadowRoot;
    const row = root?.querySelector(`[data-line="${line}"]`);
    if (!(row instanceof HTMLElement)) return false;
    const top = row.getBoundingClientRect().top + window.scrollY - 140;
    window.scrollTo(0, Math.max(0, top));
    return true;
}

/** A file's text with syntax highlighting; line numbers select lines, Shift-click a range. */
export function FileView({
    name,
    contents,
    selected,
    onSelect,
    size,
    partial = false,
    downloadHref,
}: {
    name: string;
    contents: string;
    selected?: LineRange | null;
    onSelect?: (range: LineRange | null) => void;
    /** The whole file's size in bytes, for the "Showing first … of …" note. */
    size?: number;
    /** True when `contents` is only the file's start. */
    partial?: boolean;
    downloadHref?: string;
}) {
    const options = useCodeOptions();
    const host = useRef<HTMLDivElement>(null);
    // Only the line the URL opened with scrolls into view; a click selects without moving the page.
    const initial = useRef(selected?.start ?? null);

    useEffect(() => {
        const target = initial.current;
        if (target === null) return;
        let tries = 0;
        const timer = window.setInterval(() => {
            tries += 1;
            if (scrollToLine(host.current, target) || tries > 40) {
                initial.current = null;
                window.clearInterval(timer);
            }
        }, 50);
        return () => window.clearInterval(timer);
    }, [contents]);

    // The highlighter draws its rows a moment after mounting. Until then the first lines show as
    // plain text in the same metrics, so the panel is never empty.
    const [drawn, setDrawn] = useState(false);
    const fileOptions = useMemo(
        () => ({
            ...options,
            disableFileHeader: true,
            enableLineSelection: onSelect !== undefined,
            controlledSelection: true,
            lineHoverHighlight: "number" as const,
            onLineSelected: (range: LineRange | null) => {
                onSelect?.(range ? { start: Math.min(range.start, range.end), end: Math.max(range.start, range.end) } : null);
            },
            onPostRender: () => setDrawn(true),
        }),
        [options, onSelect],
    );
    const preview = useMemo(() => contents.split("\n").slice(0, 60), [contents]);

    const total = size ?? contents.length;
    const plain = contents.length > HIGHLIGHT_MAX || partial;
    useHighlighter(name, !plain);
    if (plain) {
        const shown = contents.length > HIGHLIGHT_MAX ? contents.slice(0, contents.lastIndexOf("\n", HIGHLIGHT_MAX) + 1 || HIGHLIGHT_MAX) : contents;
        return (
            <>
                <TruncatedNote shown={shown.length} total={total} downloadHref={downloadHref} />
                <pre className="plain-code">{shown}</pre>
            </>
        );
    }
    return (
        <div ref={host} className={drawn ? "code-host" : "code-host pending"}>
            {drawn ? null : (
                <pre className="code-preview" aria-hidden="true">
                    {preview.map((line, index) => (
                        <span key={index} className="code-preview-line">
                            <span className="code-preview-number">{index + 1}</span>
                            {line || " "}
                        </span>
                    ))}
                </pre>
            )}
            <File file={{ name, contents }} selectedLines={selected ?? null} options={fileOptions} />
        </div>
    );
}

function countLines(file: FileDiffMetadata) {
    let added = 0;
    let removed = 0;
    for (const hunk of file.hunks) {
        added += hunk.additionLines;
        removed += hunk.deletionLines;
    }
    return { added, removed };
}

const STATUS: Record<FileDiffMetadata["type"], string> = {
    change: "modified",
    "rename-pure": "renamed",
    "rename-changed": "renamed",
    new: "added",
    deleted: "deleted",
};

/** GitHub's letters for a file in a change list: modified, added, deleted, renamed. */
const MARK: Record<FileDiffMetadata["type"], string> = {
    change: "M",
    "rename-pure": "R",
    "rename-changed": "R",
    new: "A",
    deleted: "D",
};

function fileId(index: number) {
    return `diff-file-${index}`;
}

/** Where a diff's files can be opened: the code view and the raw file, on either side of the change. */
export interface DiffLinks {
    /** The code view of `path` after the change, or before it for a deleted file. */
    view: (path: string, deleted: boolean) => string;
    /** Both sides' text of a changed file, so the unchanged lines between hunks can be expanded. */
    load?: (file: FileDiffMetadata) => Promise<FileDiffLoadedFiles>;
    /** The raw bytes of `path`, for an image preview. */
    raw: (path: string, deleted: boolean) => string;
}

const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i;
const LOCKFILE = /(^|\/)(Cargo\.lock|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock|mix\.lock|pubspec\.lock|Podfile\.lock)$/;
const BIG_FILE_LINES = 150;

/**
 * The same rule on commit and compare pages: deleted files, lockfiles and binaries start closed
 * behind their "Show" row, as does any other file over 150 changed lines.
 */
function startsClosed(file: FileDiffMetadata, lines: { added: number; removed: number }) {
    if (file.type === "deleted" || LOCKFILE.test(file.name) || isBinary(file)) return true;
    return lines.added + lines.removed > BIG_FILE_LINES;
}

/** `#diff-file-3`, or a line in it: `#diff-file-3-R121` on the new side, `-L40-L45` on the old. */
const FILE_ANCHOR = /^#diff-file-(\d+)(?:-([LR])(\d+)(?:-[LR]?(\d+))?)?$/;

interface DiffAnchor {
    index: number;
    lines: SelectedLineRange | null;
}

function parseAnchor(hash: string): DiffAnchor | null {
    const match = FILE_ANCHOR.exec(hash);
    if (!match?.[1]) return null;
    const index = Number(match[1]);
    if (!match[2] || !match[3]) return { index, lines: null };
    const start = Number(match[3]);
    const end = match[4] ? Number(match[4]) : start;
    return { index, lines: { start: Math.min(start, end), end: Math.max(start, end), side: match[2] === "L" ? "deletions" : "additions" } };
}

function anchorHash(index: number, lines: SelectedLineRange | null) {
    if (!lines) return `#${fileId(index)}`;
    const side = lines.side === "deletions" ? "L" : "R";
    const start = Math.min(lines.start, lines.end);
    const end = Math.max(lines.start, lines.end);
    return `#${fileId(index)}-${side}${start}${end !== start ? `-${side}${end}` : ""}`;
}

/** A path cut in its folder part, so the file name and its extension always show. */
export function PathName({ path }: { path: string }) {
    const cut = path.lastIndexOf("/");
    return (
        <span className="path-name" title={path}>
            {cut >= 0 ? (
                <span className="path-dir">
                    <bdi>{path.slice(0, cut + 1)}</bdi>
                </span>
            ) : null}
            <span className="path-base">{path.slice(cut + 1)}</span>
        </span>
    );
}

/** Every file of a unified diff with a list that jumps to each, Collapse all and Expand all. */
export function PatchView({ patch, truncated, links, totals: showTotals = true }: { patch: string; truncated: boolean; links?: DiffLinks; totals?: boolean }) {
    // Deleted files first: in a force-push or a takedown commit they are usually the point.
    const files = useMemo(
        () =>
            parsePatchFiles(patch)
                .flatMap((parsed) => parsed.files)
                .map((file, index) => ({ file, index }))
                .sort((a, b) => Number(b.file.type === "deleted") - Number(a.file.type === "deleted") || a.index - b.index)
                .map(({ file }) => file),
        [patch],
    );
    const counts = useMemo(() => files.map(countLines), [files]);
    const totals = counts.reduce((sum, lines) => ({ added: sum.added + lines.added, removed: sum.removed + lines.removed }), { added: 0, removed: 0 });
    const [open, setOpen] = useState<Set<number>>(() => new Set(files.flatMap((file, index) => (startsClosed(file, counts[index] ?? { added: 0, removed: 0 }) ? [] : [index]))));
    const [anchor, setAnchor] = useState<DiffAnchor | null>(() => parseAnchor(window.location.hash));

    // A jump link, or a URL that arrives with `#diff-file-7` or `#diff-file-7-R12`, opens that file
    // and scrolls to it, or to the line, once it renders.
    useEffect(() => {
        const reveal = () => {
            const next = parseAnchor(window.location.hash);
            setAnchor(next);
            if (!next) return;
            setOpen((previous) => (previous.has(next.index) ? previous : new Set(previous).add(next.index)));
            let tries = 0;
            const timer = window.setInterval(() => {
                tries += 1;
                const section = document.getElementById(fileId(next.index));
                const row = next.lines ? section?.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${next.lines.start}"]`) : null;
                if (row instanceof HTMLElement) {
                    window.scrollTo(0, Math.max(0, row.getBoundingClientRect().top + window.scrollY - 160));
                    window.clearInterval(timer);
                } else if (!next.lines && section) {
                    section.scrollIntoView({ block: "start" });
                    window.clearInterval(timer);
                } else if (tries > 60) {
                    section?.scrollIntoView({ block: "start" });
                    window.clearInterval(timer);
                }
            }, 50);
        };
        reveal();
        window.addEventListener("hashchange", reveal);
        return () => window.removeEventListener("hashchange", reveal);
    }, [files]);
    const selectLines = (index: number, lines: SelectedLineRange | null) => {
        const next = lines ? { index, lines } : null;
        setAnchor(next);
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search + (next ? anchorHash(index, lines) : ""));
    };

    if (files.length === 0) return <p className="empty card">No changes</p>;
    const plain = patch.length > HIGHLIGHT_MAX;
    const toggle = (index: number) =>
        setOpen((previous) => {
            const next = new Set(previous);
            if (next.has(index)) next.delete(index);
            else next.add(index);
            return next;
        });
    const fileList =
        files.length > 1 && !plain ? (
            <nav className="diff-files" aria-label="Files">
                <ul>
                    {files.map((file, index) => (
                        <li key={fileId(index)}>
                            <a href={`#${fileId(index)}`} className="diff-file-link">
                                <span className="diff-mark" data-type={file.type} title={STATUS[file.type]}>
                                    {MARK[file.type]}
                                </span>
                                <span className="mono diff-file-path">
                                    <PathName path={file.name} />
                                </span>
                                {isBinary(file) ? (
                                    <span className="faint">binary</span>
                                ) : (
                                    <span className="diff-file-counts">
                                        {counts[index]?.added ? <span className="added num">+{counts[index]?.added}</span> : null}
                                        {counts[index]?.removed ? <span className="removed num">−{counts[index]?.removed}</span> : null}
                                    </span>
                                )}
                            </a>
                        </li>
                    ))}
                </ul>
            </nav>
        ) : null;
    return (
        <div className="diff">
            {/* The summary spans the full width, so the file list and the first diff start on one line. */}
            {showTotals || files.length > 1 || truncated || plain ? (
                <div className="diff-summary-head">
                    <span className="strong">{files.length === 1 ? "1 file" : `${formatCount(files.length)} files`}</span>
                    {showTotals && totals.added ? <span className="added num">+{formatCount(totals.added)}</span> : null}
                    {showTotals && totals.removed ? <span className="removed num">−{formatCount(totals.removed)}</span> : null}
                    {truncated ? <span className="tone-warning">showing the first 2.1 MB</span> : null}
                    {plain ? <span className="faint">plain text: over 128 kB</span> : null}
                    {files.length > 1 && !plain ? (
                        <span className="diff-summary-actions">
                            {open.size === files.length ? (
                                <button type="button" className="btn sm" onClick={() => setOpen(new Set())}>
                                    Collapse all
                                </button>
                            ) : (
                                <button type="button" className="btn sm" onClick={() => setOpen(new Set(files.map((_, index) => index)))}>
                                    Expand all
                                </button>
                            )}
                        </span>
                    ) : null}
                </div>
            ) : null}
            <div className={fileList ? "diff-grid with-files" : "diff-grid"}>
                {fileList}
            <div className="diff-body">
                {plain ? (
                    <div className="card">
                        <PlainPatch patch={patch} />
                    </div>
                ) : (
                    files.map((file, index) => (
                        <DiffFile
                            key={fileId(index)}
                            id={fileId(index)}
                            file={file}
                            lines={counts[index] ?? { added: 0, removed: 0 }}
                            open={open.has(index)}
                            onToggle={() => toggle(index)}
                            links={links}
                            selected={anchor?.index === index ? anchor.lines : null}
                            onSelect={(lines) => selectLines(index, lines)}
                        />
                    ))
                )}
            </div>
            </div>
        </div>
    );
}

// The rendered metrics: 20 px rows, a collapsed-lines separator, and the host's padding.
const ROW_PX = 20;
const SEPARATOR_PX = 43;
const HOST_PADDING_PX = 28;

/** How tall a file's diff will draw, from its hunks: every shown line, plus a separator per gap. */
function estimatedHeight(file: FileDiffMetadata) {
    const first = file.hunks[0];
    const leading = first && Math.max(first.additionStart, first.deletionStart) > 1 ? 1 : 0;
    const partial = file.isPartial && file.type !== "new" && file.type !== "deleted";
    const separators = Math.max(0, file.hunks.length - 1) + leading + (partial ? 1 : 0);
    return file.unifiedLineCount * ROW_PX + separators * SEPARATOR_PX + HOST_PADDING_PX;
}

/** A file git calls binary: no hunks, and not a plain rename. */
function isBinary(file: FileDiffMetadata) {
    return file.hunks.length === 0 && file.type !== "rename-pure";
}

/**
 * A partial diff from a patch knows its hunks but not the file around them, so the last separator
 * can't say how many lines follow. Reading both sides up front makes every count exact and
 * expanding instant.
 */
function useHydrated(file: FileDiffMetadata, load: DiffLinks["load"] | undefined, enabled: boolean) {
    const [hydrated, setHydrated] = useState<FileDiffMetadata | null>(null);
    useEffect(() => {
        if (!enabled || !load || !file.isPartial || (file.type !== "change" && file.type !== "rename-changed")) return;
        let live = true;
        load(file).then(
            (files) => {
                if (live) setHydrated(hydratePartialDiff("clone", file, files));
            },
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, [file, load, enabled]);
    return hydrated;
}

function DiffFile({
    id,
    file,
    lines,
    open,
    onToggle,
    links,
    selected,
    onSelect,
}: {
    id: string;
    file: FileDiffMetadata;
    lines: { added: number; removed: number };
    open: boolean;
    onToggle: () => void;
    links?: DiffLinks;
    selected: SelectedLineRange | null;
    onSelect: (lines: SelectedLineRange | null) => void;
}) {
    const options = useCodeOptions();
    const binary = isBinary(file);
    const hydrated = useHydrated(file, links?.load, open && !binary);
    // Until the highlighter draws, the file keeps the height it will have, so nothing below it jumps.
    const [drawn, setDrawn] = useState(false);
    const diffHost = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!open) setDrawn(false);
    }, [open]);
    useHighlighter(file.name, open && !binary, file.prevName);
    const selectRef = useRef(onSelect);
    selectRef.current = onSelect;
    const diffOptions = useMemo(
        () => ({
            ...options,
            diffStyle: "unified" as const,
            diffIndicators: "classic" as const,
            disableFileHeader: true,
            loadDiffFiles: links?.load,
            expansionLineCount: 20,
            enableLineSelection: true,
            controlledSelection: true,
            lineHoverHighlight: "number" as const,
            onLineSelected: (range: SelectedLineRange | null) => selectRef.current(range),
            // The first render can come before any rows; the reserved height holds until rows exist.
            onPostRender: () => {
                if (diffHost.current?.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-line]")) setDrawn(true);
            },
        }),
        [options, links?.load],
    );
    const deleted = file.type === "deleted";
    const whole = deleted || file.type === "new";
    return (
        <section className="card diff-file" id={id} aria-label={file.name}>
            <div className={open ? "diff-file-head open" : "diff-file-head"}>
                <button type="button" className="diff-file-toggle" aria-expanded={open} onClick={onToggle}>
                    <IconChevronRight size={14} className={open ? "icon chevron open" : "icon chevron"} />
                    <span className="diff-file-name mono">
                        {file.prevName && file.prevName !== file.name ? <span className="faint">{file.prevName} → </span> : null}
                        <PathName path={file.name} />
                    </span>
                    <Badge>{STATUS[file.type]}</Badge>
                    {binary ? <Badge>binary</Badge> : null}
                    <span className="diff-file-counts">
                        {binary ? null : whole ? (
                            <span className={deleted ? "removed num" : "added num"}>{plural(lines.added + lines.removed, "line")}</span>
                        ) : (
                            <>
                                {lines.added ? <span className="added num">+{formatCount(lines.added)}</span> : null}
                                {lines.removed ? <span className="removed num">−{formatCount(lines.removed)}</span> : null}
                            </>
                        )}
                    </span>
                    {open ? null : <span className="diff-file-show">Show</span>}
                </button>
                {links ? (
                    <Link className="btn icon sm ghost" href={links.view(file.name, deleted)} title={deleted ? "View the file before this change" : "View the file at this commit"} aria-label={`View ${file.name}`}>
                        <IconFile size={14} />
                    </Link>
                ) : null}
            </div>
            {open ? (
                binary ? (
                    <BinaryPreview file={file} links={links} />
                ) : (
                    <div ref={diffHost} className="code-host" style={drawn ? undefined : { minHeight: estimatedHeight(file) }}>
                        <FileDiff fileDiff={hydrated ?? file} selectedLines={selected} options={diffOptions} />
                    </div>
                )
            ) : null}
        </section>
    );
}

/** An image shows itself from the raw file; any other binary file says so. */
function BinaryPreview({ file, links }: { file: FileDiffMetadata; links?: DiffLinks }) {
    const deleted = file.type === "deleted";
    if (!links || !IMAGE.test(file.name)) return <p className="empty">Binary file</p>;
    const raw = links.raw(file.name, deleted);
    return (
        <div className="binary-preview">
            <a href={raw} target="_blank" rel="noreferrer noopener" title="Open the image">
                <img src={raw} alt={file.name} loading="lazy" />
            </a>
        </div>
    );
}

/** Two versions of a text file, such as a model's config.json in two revisions. */
export function TextDiff({ name, before, after }: { name: string; before: string; after: string }) {
    const options = useCodeOptions();
    useHighlighter(name, before !== after);
    if (before === after) return <p className="empty">Same text</p>;
    return (
        <div className="code-host">
            <MultiFileDiff
                oldFile={{ name, contents: before }}
                newFile={{ name, contents: after }}
                options={{ ...options, diffStyle: "unified", diffIndicators: "classic", disableFileHeader: true }}
            />
        </div>
    );
}

type LineTone = "meta" | "hunk" | "added" | "removed" | "";

function lineTone(line: string): LineTone {
    if (line.startsWith("diff ") || line.startsWith("+++ ") || line.startsWith("--- ")) return "meta";
    if (line.startsWith("@@")) return "hunk";
    if (line.startsWith("+")) return "added";
    if (line.startsWith("-")) return "removed";
    return "";
}

/** A unified diff as text, with each run of added, removed, and header lines colored. */
function PlainPatch({ patch }: { patch: string }) {
    const runs = useMemo(() => {
        const result: { tone: LineTone; text: string }[] = [];
        for (const line of patch.split("\n")) {
            const tone = lineTone(line);
            const last = result.at(-1);
            if (last && last.tone === tone) last.text += `${line}\n`;
            else result.push({ tone, text: `${line}\n` });
        }
        return result;
    }, [patch]);
    return (
        <pre className="plain-code">
            {runs.map((run, index) => (
                <span key={index} className={run.tone || undefined}>
                    {run.text}
                </span>
            ))}
        </pre>
    );
}
