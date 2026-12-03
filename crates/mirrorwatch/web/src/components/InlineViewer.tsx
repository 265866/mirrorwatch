import { useEffect, useState, type ReactNode } from "react";
import { blobUrl, getText } from "../api/client";
import type { StoredFile } from "../api/types";
import { baseName, formatBytes, formatCount } from "../lib/format";
import { hrefWithParams, navigate } from "../lib/router";
import { FileView } from "./LazyDiff";
import { IconDownload, IconX } from "./icons";
import { CodeSkeleton, CopyButton, ErrorState, isShortcut } from "./ui";

// True while the open panel's history entry is one this page pushed, so closing it can go Back.
let pushedOpen = false;

/**
 * Opens or closes the panel that `key` names in the URL. Opening adds a history entry, so Back
 * closes it; switching to another file replaces it; closing goes back to before.
 */
export function setOpenPanel(key: string, patch: Record<string, string | null>) {
    const href = hrefWithParams(patch);
    const isOpen = new URLSearchParams(window.location.search).has(key);
    const opening = patch[key] != null;
    if (opening && !isOpen) {
        pushedOpen = true;
        navigate(href);
    } else if (!opening && pushedOpen) {
        pushedOpen = false;
        window.history.back();
    } else {
        navigate(href, { replace: true });
    }
}

/** Esc closes the open panel, unless a dialog is open. */
export function useEscapeToClose(open: boolean, close: () => void) {
    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape" && isShortcut(event) && !document.querySelector("dialog[open]")) close();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open, close]);
}

/** A stored file's text, read once per file. */
export function useStoredText(file: StoredFile | null, name: string) {
    const url = file ? blobUrl(file.sha256, baseName(name), true) : null;
    const [state, setState] = useState<{ url: string; text: string | null; error: string | null } | null>(null);
    useEffect(() => {
        if (!url) return;
        const controller = new AbortController();
        setState({ url, text: null, error: null });
        getText(url, controller.signal)
            .then((text) => setState({ url, text, error: null }))
            .catch((error: unknown) => {
                if (!controller.signal.aborted) setState({ url, text: null, error: error instanceof Error ? error.message : String(error) });
            });
        return () => controller.abort();
    }, [url]);
    return state?.url === url ? state : null;
}

/** The panel under a file row: its own header (what it is, its size, a download, and ×), then the body. */
export function InlinePanel({ name, file, what, onClose, children }: { name: string; file: StoredFile; what: string; onClose: () => void; children: ReactNode }) {
    const download = baseName(name);
    return (
        <div className="inline-viewer" role="region" aria-label={name}>
            <div className="inline-head">
                <span className="inline-head-name mono">{name}</span>
                <span className="faint">
                    {what} · {formatBytes(file.size)}
                </span>
                <span className="inline-head-end">
                    <a className="btn sm" href={blobUrl(file.sha256, download)} download={download} aria-label={`Download ${name}`} title={`Download ${download}`}>
                        <IconDownload size={14} />
                        Download
                    </a>
                    <button type="button" className="btn icon sm ghost" onClick={onClose} aria-label={`Close ${download}`} title="Close (Esc)">
                        <IconX size={14} />
                    </button>
                </span>
            </div>
            <div className="inline-body">{children}</div>
        </div>
    );
}

/**
 * A stored file with no text to show, because it is binary or too large: what it is and how it is
 * kept, with its download in the panel's header.
 */
export function InlineFacts({ name, file, tooLarge, onClose }: { name: string; file: StoredFile; tooLarge: boolean; onClose: () => void }) {
    const saved = file.compressed && file.size > 0 ? Math.min(99, Math.round((1 - file.stored_size / file.size) * 100)) : null;
    return (
        <InlinePanel name={name} file={file} what={tooLarge ? "too large to view" : "no text preview"} onClose={onClose}>
            <dl className="file-facts">
                <dt>Size</dt>
                <dd title={`${formatCount(file.size)} bytes`}>{formatBytes(file.size)}</dd>
                <dt>Stored</dt>
                <dd>
                    {formatBytes(file.stored_size)}
                    <span className="faint">{saved !== null ? ` · zstd −${saved}%` : " · as is"}</span>
                </dd>
                <dt>SHA-256</dt>
                <dd className="file-facts-hash">
                    <span className="mono">{file.sha256}</span>
                    <CopyButton value={file.sha256} label="Copy SHA-256" />
                </dd>
            </dl>
        </InlinePanel>
    );
}

/** The one inline viewer for a stored text file: model files and release files alike. */
export function InlineText({ name, file, onClose }: { name: string; file: StoredFile; onClose: () => void }) {
    const read = useStoredText(file, name);
    return (
        <InlinePanel name={name} file={file} what="view" onClose={onClose}>
            {read?.error ? (
                <ErrorState message={read.error} />
            ) : read?.text != null ? (
                <FileView name={name} contents={read.text} size={file.size} downloadHref={blobUrl(file.sha256, baseName(name))} />
            ) : (
                <CodeSkeleton lines={8} />
            )}
        </InlinePanel>
    );
}
