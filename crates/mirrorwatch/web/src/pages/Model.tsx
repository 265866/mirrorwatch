import { CopyButton } from "pergola";
import { useState } from "react";
import { blobUrl, revisionArchiveUrl } from "../api/client";
import type { ModelFile, ModelRevision } from "../api/types";
import { DownloadRow } from "../components/DownloadRow";
import { InlineFacts, InlinePanel, InlineText, setOpenPanel, useEscapeToClose, useStoredText } from "../components/InlineViewer";
import { TextDiff } from "../components/LazyDiff";
import { IconChevronRight, IconDownload } from "../components/icons";
import { Badge, CodeSkeleton, Empty, ErrorState, Meta, useTimeLabels } from "../components/ui";
import { baseName, formatBytes, plural } from "../lib/format";
import { useLocation } from "../lib/router";
import type { ModelDetail } from "./Item";

const VIEWABLE_MAX = 1_000_000;
const TEXT_EXTENSIONS = /\.(json|md|txt|yaml|yml|py|jinja|toml|cfg|ini|csv|tsv)$/i;
const TEXT_NAMES = new Set(["README", "LICENSE", "LICENSE.txt", "NOTICE", ".gitattributes", "USE_POLICY"]);

function textual(file: ModelFile) {
    const base = baseName(file.path);
    return TEXT_EXTENSIONS.test(base) || TEXT_NAMES.has(base);
}

function viewable(file: ModelFile) {
    return file.size <= VIEWABLE_MAX && textual(file);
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

/** Opening a file adds a history entry, so Back closes it; switching files replaces it; closing goes back to before. */
function setOpenFile(next: OpenFile | null) {
    setOpenPanel("file", { rev: next?.rev ?? null, file: next?.path ?? null, diff: next?.diff ? "1" : null });
}

function closeFile() {
    setOpenFile(null);
}

/** A model's revisions, newest first; each opens to its files. Esc closes an open file. */
export function ModelBody({ item }: { item: ModelDetail }) {
    const openFile = useOpenFile();
    useEscapeToClose(openFile !== null, closeFile);
    const time = useTimeLabels(item.revisions.map((revision) => revision.first_seen_at));
    return (
        <div className="tab-stack">
            {item.revisions.length === 0 ? (
                <Empty>No revision kept yet</Empty>
            ) : (
                <section className="revisions" aria-label="Revisions">
                    {item.revisions.map((revision, index) => (
                        <Revision
                            key={revision.revision}
                            name={item.name}
                            revision={revision}
                            previous={item.revisions[index + 1] ?? null}
                            current={index === 0}
                            when={time.label(revision.first_seen_at)}
                            whenTitle={time.tooltip(revision.first_seen_at)}
                            openFile={openFile?.rev === revision.revision ? openFile : null}
                        />
                    ))}
                </section>
            )}
        </div>
    );
}

function Revision({
    name,
    revision,
    previous,
    current,
    when,
    whenTitle,
    openFile,
}: {
    name: string;
    revision: ModelRevision;
    previous: ModelRevision | null;
    current: boolean;
    when: string;
    whenTitle: string;
    openFile: OpenFile | null;
}) {
    const [expanded, setExpanded] = useState(current || openFile !== null);
    const open = expanded || openFile !== null;
    const total = revision.files.reduce((sum, file) => sum + file.size, 0);
    const oldOf = (file: ModelFile) => previous?.files.find((old) => old.path === file.path) ?? null;
    const changed = previous ? revision.files.filter((file) => oldOf(file)?.sha256 !== file.sha256) : [];
    const canDiff = (file: ModelFile) => {
        const old = oldOf(file);
        return old !== null && old.sha256 !== file.sha256 && viewable(file) && viewable(old);
    };
    const openChange = (file: ModelFile) => {
        setExpanded(true);
        setOpenFile({ rev: revision.revision, path: file.path, diff: canDiff(file) });
    };
    const changedPaths = new Set(changed.map((file) => file.path));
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
                    <span className="hash strong">{revision.revision.slice(0, 7)}</span>
                </button>
                <CopyButton value={revision.revision} label="Copy revision id" />
                {current ? <Badge>current</Badge> : null}
                {revision.completed_at ? null : <Badge>incomplete</Badge>}
                <Meta className="revision-meta">
                    <span>
                        {plural(revision.files.length, "file")} · {formatBytes(total)}
                    </span>
                    {previous ? (
                        changed.length === 0 ? (
                            <span>no file changed</span>
                        ) : (
                            <span className="revision-changes">
                                {changed.map((file, index) => (
                                    <span key={file.path}>
                                        {index > 0 ? ", " : null}
                                        <button
                                            type="button"
                                            className="link-inline"
                                            onClick={() => openChange(file)}
                                            title={canDiff(file) ? "Diff with the previous revision" : viewable(file) ? "View the file" : "Show the file's details"}
                                        >
                                            {baseName(file.path)}
                                        </button>
                                    </span>
                                ))}{" "}
                                changed
                            </span>
                        )
                    ) : (
                        <span>first kept</span>
                    )}
                </Meta>
                <time className="revision-when" dateTime={revision.first_seen_at} title={`First seen ${whenTitle}`}>
                    {when}
                </time>
                <a className="btn sm revision-archive" href={revisionArchiveUrl(name, revision.revision)} download title={`Every kept file of ${revision.revision.slice(0, 7)}, at its path`}>
                    <IconDownload size={14} />
                    <span>
                        All files<span className="hide-phone"> (.tar)</span>
                    </span>
                </a>
            </div>
            {open ? (
                <div className="download-list">
                    {revision.files.map((file) => {
                        const old = oldOf(file);
                        const diffable = canDiff(file);
                        const isOpen = openFile?.path === file.path;
                        const showing = isOpen ? (openFile?.diff && diffable ? "diff" : "file") : null;
                        const text = viewable(file);
                        return (
                            <DownloadRow
                                key={file.path}
                                name={file.path}
                                file={file}
                                href={blobUrl(file.sha256, baseName(file.path))}
                                open={{ onClick: () => setOpenFile(showing === "file" ? null : { rev: revision.revision, path: file.path, diff: false }), pressed: showing === "file", text }}
                                tag={
                                    changedPaths.has(file.path) ? (
                                        diffable ? (
                                            <button
                                                type="button"
                                                className={showing === "diff" ? "file-tag badge active" : "file-tag badge"}
                                                aria-pressed={showing === "diff"}
                                                title="Diff with the previous revision"
                                                onClick={() => setOpenFile(showing === "diff" ? null : { rev: revision.revision, path: file.path, diff: true })}
                                            >
                                                changed
                                            </button>
                                        ) : (
                                            <span className="file-tag badge" title="Not text, so no diff to show">
                                                changed
                                            </span>
                                        )
                                    ) : null
                                }
                            >
                                {showing === "file" ? (
                                    text ? (
                                        <InlineText name={file.path} file={file} onClose={closeFile} />
                                    ) : (
                                        <InlineFacts name={file.path} file={file} tooLarge={textual(file)} onClose={closeFile} />
                                    )
                                ) : null}
                                {showing === "diff" && old ? <InlineDiff before={old} after={file} /> : null}
                            </DownloadRow>
                        );
                    })}
                </div>
            ) : null}
        </article>
    );
}

function InlineDiff({ before, after }: { before: ModelFile; after: ModelFile }) {
    const old = useStoredText(before, before.path);
    const next = useStoredText(after, after.path);
    const error = old?.error ?? next?.error;
    return (
        <InlinePanel name={after.path} file={after} what="diff with the previous revision" onClose={closeFile}>
            {error ? (
                <ErrorState message={error} />
            ) : old?.text != null && next?.text != null ? (
                <TextDiff name={after.path} before={old.text} after={next.text} />
            ) : (
                <CodeSkeleton lines={8} />
            )}
        </InlinePanel>
    );
}
