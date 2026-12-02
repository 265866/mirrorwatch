import { useEffect, useState } from "react";
import { blobUrl, getText } from "../api/client";
import type { ModelFile, ModelRevision } from "../api/types";
import { DownloadRow } from "../components/DownloadRow";
import { FileView, TextDiff } from "../components/LazyDiff";
import { IconChevronRight, IconDiff, IconFile } from "../components/icons";
import { Badge, CopyButton, Empty, ErrorState, Meta, SkeletonList, When } from "../components/ui";
import { baseName, formatBytes, plural } from "../lib/format";
import { hrefWithParams, navigate, useLocation } from "../lib/router";
import type { ModelDetail } from "./Item";

const VIEWABLE_MAX = 1_000_000;
const TEXT_EXTENSIONS = /\.(json|md|txt|yaml|yml|py|jinja|toml|cfg|ini|csv|tsv)$/i;
const TEXT_NAMES = new Set(["README", "LICENSE", "LICENSE.txt", "NOTICE", ".gitattributes", "USE_POLICY"]);

function viewable(file: ModelFile) {
    const base = baseName(file.path);
    return file.size <= VIEWABLE_MAX && (TEXT_EXTENSIONS.test(base) || TEXT_NAMES.has(base));
}

/** The open file is in the URL: `?rev=<revision>&file=<path>[&diff=1]`. */
interface OpenFile {
    rev: string;
    path: string;
    diff: boolean;
}

function useOpenFile(): OpenFile | null {
    const { params } = useLocation();
    const rev = params.get("rev");
    const path = params.get("file");
    return rev && path ? { rev, path, diff: params.get("diff") === "1" } : null;
}

function setOpenFile(next: OpenFile | null) {
    navigate(hrefWithParams({ rev: next?.rev ?? null, file: next?.path ?? null, diff: next?.diff ? "1" : null }), { replace: true });
}

/** A model's revisions, newest first; each opens to its files. */
export function ModelBody({ item }: { item: ModelDetail }) {
    const openFile = useOpenFile();
    if (item.revisions.length === 0) return <Empty>No revision kept yet</Empty>;
    return (
        <section className="revisions" aria-label="Revisions">
            <h2 className="section-title">
                Revisions <span className="count">{item.revisions.length}</span>
            </h2>
            {item.revisions.map((revision, index) => (
                <Revision
                    key={revision.revision}
                    revision={revision}
                    previous={item.revisions[index + 1] ?? null}
                    current={index === 0}
                    openFile={openFile?.rev === revision.revision ? openFile : null}
                />
            ))}
        </section>
    );
}

function Revision({
    revision,
    previous,
    current,
    openFile,
}: {
    revision: ModelRevision;
    previous: ModelRevision | null;
    current: boolean;
    openFile: OpenFile | null;
}) {
    const [expanded, setExpanded] = useState(current || openFile !== null);
    const open = expanded || openFile !== null;
    const total = revision.files.reduce((sum, file) => sum + file.size, 0);
    const changed = previous
        ? revision.files.filter((file) => previous.files.find((old) => old.path === file.path)?.sha256 !== file.sha256)
        : [];
    return (
        <article className={open ? "card revision open" : "card revision"}>
            <div className="revision-head">
                <button
                    type="button"
                    className="revision-toggle"
                    aria-expanded={open}
                    onClick={() => {
                        if (open && openFile) setOpenFile(null);
                        setExpanded(!open);
                    }}
                >
                    <IconChevronRight size={14} className={open ? "icon chevron open" : "icon chevron"} />
                    <span className="revision-id">
                        <span className="hash strong">{revision.revision.slice(0, 7)}</span>
                        {current ? <Badge tone="ok">current</Badge> : null}
                        {revision.completed_at ? null : <Badge tone="warning">incomplete</Badge>}
                    </span>
                    <Meta className="revision-meta">
                        <span>{plural(revision.files.length, "file")}</span>
                        <span title="The files' full size; the overview counts what they take on disk">{formatBytes(total)} files total</span>
                        {previous ? <span>{changed.length === 0 ? "no file changed" : `${plural(changed.length, "file")} changed`}</span> : null}
                    </Meta>
                </button>
                <span className="revision-when">
                    <When at={revision.first_seen_at} prefix="seen " />
                </span>
                <CopyButton value={revision.revision} label="Copy revision id" />
            </div>
            {open ? (
                <div className="download-list">
                    {revision.files.map((file) => {
                        const old = previous?.files.find((candidate) => candidate.path === file.path) ?? null;
                        const diffable = old !== null && old.sha256 !== file.sha256 && viewable(file) && viewable(old);
                        const isOpen = openFile?.path === file.path;
                        const showing = isOpen ? (openFile?.diff && diffable ? "diff" : "text") : null;
                        return (
                            <DownloadRow
                                key={file.path}
                                name={file.path}
                                file={file}
                                href={blobUrl(file.sha256, baseName(file.path))}
                                actions={
                                    <>
                                        {diffable ? (
                                            <button
                                                type="button"
                                                className={showing === "diff" ? "btn sm ghost active" : "btn sm ghost"}
                                                aria-label="Diff with the previous revision"
                                                aria-pressed={showing === "diff"}
                                                title="Diff with the previous revision"
                                                onClick={() => setOpenFile(showing === "diff" ? null : { rev: revision.revision, path: file.path, diff: true })}
                                            >
                                                <IconDiff size={14} />
                                                <span className="hide-phone">Diff</span>
                                            </button>
                                        ) : null}
                                        {viewable(file) ? (
                                            <button
                                                type="button"
                                                className={showing === "text" ? "btn sm ghost active" : "btn sm ghost"}
                                                aria-label="View the file"
                                                aria-pressed={showing === "text"}
                                                title="View the file"
                                                onClick={() => setOpenFile(showing === "text" ? null : { rev: revision.revision, path: file.path, diff: false })}
                                            >
                                                <IconFile size={14} />
                                                <span className="hide-phone">View</span>
                                            </button>
                                        ) : null}
                                    </>
                                }
                            >
                                {showing === "text" ? <InlineFile file={file} /> : null}
                                {showing === "diff" && old ? <InlineDiff before={old} after={file} /> : null}
                            </DownloadRow>
                        );
                    })}
                </div>
            ) : null}
        </article>
    );
}

function useText(file: ModelFile | null) {
    const url = file ? blobUrl(file.sha256, baseName(file.path), true) : null;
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

function InlineFile({ file }: { file: ModelFile }) {
    const read = useText(file);
    return (
        <div className="inline-viewer">
            {read?.error ? <ErrorState message={read.error} /> : read?.text != null ? <FileView name={file.path} contents={read.text} /> : <SkeletonList rows={4} meta={false} />}
        </div>
    );
}

function InlineDiff({ before, after }: { before: ModelFile; after: ModelFile }) {
    const old = useText(before);
    const next = useText(after);
    const error = old?.error ?? next?.error;
    return (
        <div className="inline-viewer">
            {error ? (
                <ErrorState message={error} />
            ) : old?.text != null && next?.text != null ? (
                <TextDiff name={after.path} before={old.text} after={next.text} />
            ) : (
                <SkeletonList rows={4} meta={false} />
            )}
        </div>
    );
}
