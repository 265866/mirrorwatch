import { CopyButton, ErrorState, formatBytes, formatNumber, IconButton, IconX, KeyValue, KeyValueRow, MetaRow, Skeleton, useShortcuts } from "pergola";
import { useEffect, useState, type ReactNode } from "react";
import { blobUrl, getText } from "../api/client";
import type { StoredFile } from "../api/types";
import { baseName, storedAs } from "../lib/format";
import { hrefWithParams, navigate } from "../lib/router";
import { FileView } from "./LazyDiff";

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

/** Esc closes the open panel, unless a dialog or a menu is open. */
export function useEscapeToClose(open: boolean, close: () => void) {
    useShortcuts([{ keys: "Escape", label: "Close the open file", run: close }], open);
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

/** What opens under a file row: its text or its diff, under a line that says how the file is kept. */
export function InlinePanel({ name, file, what, onClose, children }: { name: string; file: StoredFile; what?: string; onClose: () => void; children: ReactNode }) {
    return (
        <Panel
            name={name}
            onClose={onClose}
            head={
                <MetaRow className="muted">
                    {what}
                    <span>stored {storedAs(file)}</span>
                    <span className="mono digest" title={`sha256 ${file.sha256}`}>
                        sha256 {file.sha256.slice(0, 12)}…
                        <CopyButton size="sm" value={file.sha256} label="Copy SHA-256" />
                    </span>
                </MetaRow>
            }
        >
            {children}
        </Panel>
    );
}

function Panel({ name, head, onClose, children }: { name: string; head: ReactNode; onClose: () => void; children?: ReactNode }) {
    return (
        <div className="inline-viewer" role="region" aria-label={name}>
            <div className="inline-head">
                {head}
                <IconButton size="sm" label={`Close ${baseName(name)}`} title="Close (Esc)" icon={<IconX size={14} />} onClick={onClose} />
            </div>
            {children ? <div className="inline-body">{children}</div> : null}
        </div>
    );
}

/** The one inline viewer for a stored file: model files and release files alike. Without text to show, its facts. */
export function InlineFile({ name, file, text, tooLarge, onClose }: { name: string; file: StoredFile; text: boolean; tooLarge: boolean; onClose: () => void }) {
    if (text) {
        return (
            <InlinePanel name={name} file={file} onClose={onClose}>
                <StoredText name={name} file={file} />
            </InlinePanel>
        );
    }
    return (
        <Panel
            name={name}
            onClose={onClose}
            head={
                <KeyValue>
                    <KeyValueRow label="Preview">{tooLarge ? "Too large to view" : "Not text"}</KeyValueRow>
                    <KeyValueRow label="Size">
                        <span title={`${formatNumber(file.size)} bytes`}>{formatBytes(file.size)}</span>
                    </KeyValueRow>
                    <KeyValueRow label="Stored">{storedAs(file)}</KeyValueRow>
                    <KeyValueRow label="SHA-256" mono action={<CopyButton size="sm" value={file.sha256} label="Copy SHA-256" />}>
                        {file.sha256}
                    </KeyValueRow>
                </KeyValue>
            }
        />
    );
}

function StoredText({ name, file }: { name: string; file: StoredFile }) {
    const read = useStoredText(file, name);
    if (read?.error) return <ErrorState error={read.error} />;
    if (read?.text == null) return <Skeleton lines={8} />;
    return <FileView name={name} contents={read.text} size={file.size} downloadHref={blobUrl(file.sha256, baseName(name))} />;
}
