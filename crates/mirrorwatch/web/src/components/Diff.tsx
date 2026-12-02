import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { File, FileDiff, MultiFileDiff } from "@pierre/diffs/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatCount } from "../lib/format";
import { useTheme } from "../lib/theme";
import { Link } from "../lib/router";
import { IconChevronRight, IconFile } from "./icons";
import { Badge } from "./ui";

export interface LineRange {
    start: number;
    end: number;
}

const THEMES = { dark: "pierre-dark", light: "pierre-light" } as const;

function useCodeOptions() {
    const theme = useTheme();
    return { theme: THEMES, themeType: theme, overflow: "scroll" } as const;
}

// Building the highlighted DOM blocks the main thread: 330 ms for a 250 KB file, over a second
// at 1 MB. Moving Shiki to @pierre/diffs' worker pool left the same freeze, since most of it is
// the DOM, so larger text is shown as plain lines instead.
const HIGHLIGHT_MAX = 128 * 1024;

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
}: {
    name: string;
    contents: string;
    selected?: LineRange | null;
    onSelect?: (range: LineRange | null) => void;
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

    if (contents.length > HIGHLIGHT_MAX) {
        return (
            <>
                <p className="notice-line">Plain text: over 128 KiB</p>
                <pre className="plain-code">{contents}</pre>
            </>
        );
    }
    return (
        <div ref={host} className="code-host">
            <File
                file={{ name, contents }}
                selectedLines={selected ?? null}
                options={{
                    ...options,
                    disableFileHeader: true,
                    enableLineSelection: onSelect !== undefined,
                    controlledSelection: true,
                    lineHoverHighlight: "number",
                    onLineSelected: (range) => {
                        onSelect?.(range ? { start: Math.min(range.start, range.end), end: Math.max(range.start, range.end) } : null);
                    },
                }}
            />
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

function fileId(index: number) {
    return `diff-file-${index}`;
}

/** Where a diff's files can be opened: the code view and the raw file, on either side of the change. */
export interface DiffLinks {
    /** The code view of `path` after the change, or before it for a deleted file. */
    view: (path: string, deleted: boolean) => string;
    /** The raw bytes of `path`, for an image preview. */
    raw: (path: string, deleted: boolean) => string;
}

const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i;
/** A diff this small opens every file; a bigger one starts with its large or whole-file changes closed. */
const SMALL_DIFF_LINES = 500;
const SMALL_DIFF_FILES = 3;
const BIG_FILE_LINES = 120;

/** Every file of a unified diff with a summary that jumps to each. */
export function PatchView({ patch, truncated, links }: { patch: string; truncated: boolean; links?: DiffLinks }) {
    const files = useMemo(() => parsePatchFiles(patch).flatMap((parsed) => parsed.files), [patch]);
    const counts = useMemo(() => files.map(countLines), [files]);
    const totals = counts.reduce((sum, lines) => ({ added: sum.added + lines.added, removed: sum.removed + lines.removed }), { added: 0, removed: 0 });
    if (files.length === 0) return <p className="empty card">No changes</p>;
    const plain = patch.length > HIGHLIGHT_MAX;
    const small = files.length <= SMALL_DIFF_FILES || totals.added + totals.removed <= SMALL_DIFF_LINES;
    return (
        <div className="diff">
            <div className="diff-summary">
                <div className="diff-summary-head">
                    <span className="strong">{files.length === 1 ? "1 file" : `${formatCount(files.length)} files`}</span>
                    <span className="added num">+{formatCount(totals.added)}</span>
                    <span className="removed num">−{formatCount(totals.removed)}</span>
                    {truncated ? <span className="tone-warning">cut at 2 MiB</span> : null}
                    {plain ? <span className="faint">plain text: over 128 KiB</span> : null}
                </div>
                {files.length > 1 && !plain ? (
                    <ul className="diff-files">
                        {files.map((file, index) => (
                            <li key={fileId(index)}>
                                <a href={`#${fileId(index)}`} className="diff-file-link">
                                    <span className="diff-dot" data-type={file.type} aria-hidden="true" />
                                    <span className="mono">{file.name}</span>
                                    {isBinary(file) ? (
                                        <span className="faint">binary</span>
                                    ) : (
                                        <>
                                            <span className="added num">+{counts[index]?.added ?? 0}</span>
                                            <span className="removed num">−{counts[index]?.removed ?? 0}</span>
                                        </>
                                    )}
                                </a>
                            </li>
                        ))}
                    </ul>
                ) : null}
            </div>
            {plain ? (
                <div className="card">
                    <PlainPatch patch={patch} />
                </div>
            ) : (
                files.map((file, index) => {
                    const lines = counts[index] ?? { added: 0, removed: 0 };
                    const whole = file.type === "deleted" || file.type === "new";
                    const size = lines.added + lines.removed;
                    const startOpen = small || !(size > BIG_FILE_LINES || (whole && size > 20));
                    return <DiffFile key={fileId(index)} id={fileId(index)} file={file} lines={lines} startOpen={startOpen} links={links} />;
                })
            )}
        </div>
    );
}

/** A file git calls binary: no hunks, and not a plain rename. */
function isBinary(file: FileDiffMetadata) {
    return file.hunks.length === 0 && file.type !== "rename-pure";
}

function DiffFile({
    id,
    file,
    lines,
    startOpen,
    links,
}: {
    id: string;
    file: FileDiffMetadata;
    lines: { added: number; removed: number };
    startOpen: boolean;
    links?: DiffLinks;
}) {
    const options = useCodeOptions();
    const binary = isBinary(file);
    const deleted = file.type === "deleted";
    const [open, setOpen] = useState(startOpen);
    const whole = deleted || file.type === "new";
    return (
        <section className="card diff-file" id={id} aria-label={file.name}>
            <div className={open ? "diff-file-head open" : "diff-file-head"}>
                <button type="button" className="diff-file-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
                    <IconChevronRight size={14} className={open ? "icon chevron open" : "icon chevron"} />
                    <span className="diff-file-name mono">
                        {file.prevName && file.prevName !== file.name ? (
                            <>
                                <span className="faint">{file.prevName} → </span>
                                {file.name}
                            </>
                        ) : (
                            file.name
                        )}
                    </span>
                    <Badge tone={deleted ? "danger" : file.type === "new" ? "ok" : undefined}>{STATUS[file.type]}</Badge>
                    {binary ? <Badge>binary</Badge> : whole ? <span className="faint">{formatCount(lines.added + lines.removed)} lines</span> : null}
                    <span className="diff-file-counts">
                        {lines.added ? <span className="added num">+{formatCount(lines.added)}</span> : null}
                        {lines.removed ? <span className="removed num">−{formatCount(lines.removed)}</span> : null}
                    </span>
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
                    <div className="code-host">
                        <FileDiff fileDiff={file} options={{ ...options, diffStyle: "unified", disableFileHeader: true }} />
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
    if (before === after) return <p className="empty">Same text</p>;
    return (
        <div className="code-host">
            <MultiFileDiff
                oldFile={{ name, contents: before }}
                newFile={{ name, contents: after }}
                options={{ ...options, diffStyle: "unified", disableFileHeader: true }}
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
