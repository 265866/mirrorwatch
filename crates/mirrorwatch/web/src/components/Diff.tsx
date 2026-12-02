import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { File, FileDiff } from "@pierre/diffs/react";
import { useMemo } from "react";

const CODE_OPTIONS = {
    theme: "pierre-dark",
    themeType: "dark",
    overflow: "scroll",
} as const;

// Building the highlighted DOM blocks the main thread: 330 ms for a 250 KB file, over a second
// at 1 MB. Moving Shiki to @pierre/diffs' worker pool left the same freeze, since most of it is
// the DOM, so larger text is shown as plain lines instead.
const HIGHLIGHT_MAX = 128 * 1024;
const HIGHLIGHT_MAX_LABEL = "128 KiB";

/** A file's text with syntax highlighting. */
export function FileView({ name, contents }: { name: string; contents: string }) {
    if (contents.length > HIGHLIGHT_MAX) {
        return (
            <>
                <p className="empty">Plain text over {HIGHLIGHT_MAX_LABEL}</p>
                <pre className="plain-code">{contents}</pre>
            </>
        );
    }
    return <File file={{ name, contents }} options={{ ...CODE_OPTIONS, disableFileHeader: true }} />;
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

/** Every file of a unified diff, one card each, with a count of what changed. */
export function PatchView({ patch, truncated }: { patch: string; truncated: boolean }) {
    const files = useMemo(() => parsePatchFiles(patch).flatMap((parsed) => parsed.files), [patch]);
    const totals = useMemo(
        () =>
            files.reduce(
                (sum, file) => {
                    const lines = countLines(file);
                    return { added: sum.added + lines.added, removed: sum.removed + lines.removed };
                },
                { added: 0, removed: 0 },
            ),
        [files],
    );
    if (files.length === 0) return <div className="card empty">No changes</div>;
    const plain = patch.length > HIGHLIGHT_MAX;
    return (
        <div className="diff-list">
            <div className="diff-summary">
                <span>
                    {files.length} {files.length === 1 ? "file" : "files"}
                </span>
                <span className="added">+{totals.added}</span>
                <span className="removed">−{totals.removed}</span>
                {truncated ? <span className="tone-warning">Cut at 2 MiB</span> : null}
                {plain ? <span>Plain text over {HIGHLIGHT_MAX_LABEL}</span> : null}
            </div>
            {plain ? (
                <div className="card">
                    <PlainPatch patch={patch} />
                </div>
            ) : (
                files.map((file, index) => (
                    <div className="card" key={`${file.name}-${index}`}>
                        <FileDiff fileDiff={file} options={{ ...CODE_OPTIONS, diffStyle: "unified", stickyHeader: true }} />
                    </div>
                ))
            )}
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
