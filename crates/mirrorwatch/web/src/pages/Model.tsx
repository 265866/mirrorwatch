import { Badge, CopyButton, EmptyState, ErrorState, formatBytes, formatCount, IconChevronRight, IconDownload, LinkButton, List, MetaRow, Skeleton } from "pergola";
import { useState } from "react";
import { blobUrl, revisionArchiveUrl } from "../api/client";
import type { ModelFile, ModelRevision } from "../api/types";
import { InlineFile, InlinePanel, setOpenPanel, useEscapeToClose, useStoredText } from "../components/InlineViewer";
import { TextDiff } from "../components/LazyDiff";
import { StoredFileRow } from "../components/StoredFileRow";
import { baseName, shortOid } from "../lib/format";
import { useLocation } from "../lib/router";
import { fullDate, useTimeLabels } from "../lib/times";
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
    const times = useTimeLabels(item.revisions.map((revision) => revision.first_seen_at));
    if (item.revisions.length === 0) return <EmptyState title="No revision kept yet" />;
    return (
        <section className="stack" aria-label="Revisions">
            {item.revisions.map((revision, index) => (
                <Revision
                    key={revision.revision}
                    name={item.name}
                    revision={revision}
                    previous={item.revisions[index + 1] ?? null}
                    current={index === 0}
                    when={times[index] ?? ""}
                    openFile={openFile?.rev === revision.revision ? openFile : null}
                />
            ))}
        </section>
    );
}

function Revision({
    name,
    revision,
    previous,
    current,
    when,
    openFile,
}: {
    name: string;
    revision: ModelRevision;
    previous: ModelRevision | null;
    current: boolean;
    when: string;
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
    return (
        <article className="panel">
            <div className="panel-head pg-cover-host">
                <button
                    type="button"
                    className="panel-toggle pg-cover"
                    aria-expanded={open}
                    onClick={() => {
                        if (open && openFile) setOpenFile(null);
                        setExpanded(!open);
                    }}
                >
                    <IconChevronRight size={14} className="chevron" />
                    <span className="mono">{shortOid(revision.revision)}</span>
                </button>
                <CopyButton size="sm" value={revision.revision} label="Copy revision id" />
                {current ? <Badge>current</Badge> : null}
                {revision.completed_at ? null : <Badge>incomplete</Badge>}
                <MetaRow className="muted panel-facts">
                    <span>{formatCount(revision.files.length, "file")}</span>
                    <span>{formatBytes(total)}</span>
                    {!previous ? (
                        <span>first kept</span>
                    ) : changed.length === 0 ? (
                        <span>no file changed</span>
                    ) : (
                        <span>
                            {changed.map((file, index) => (
                                <span key={file.path}>
                                    {index > 0 ? ", " : null}
                                    <button type="button" className="link" onClick={() => openChange(file)} title={canDiff(file) ? "Diff with the previous revision" : viewable(file) ? "View the file" : "Show the file's details"}>
                                        {baseName(file.path)}
                                    </button>
                                </span>
                            ))}{" "}
                            changed
                        </span>
                    )}
                </MetaRow>
                <time className="muted" dateTime={revision.first_seen_at} title={`First seen ${fullDate(revision.first_seen_at)}`}>
                    {when}
                </time>
                <LinkButton size="sm" icon={<IconDownload size={14} />} href={revisionArchiveUrl(name, revision.revision)} download title={`Every kept file of ${shortOid(revision.revision)}, at its path`}>
                    All files (.tar)
                </LinkButton>
            </div>
            {open ? (
                <List label={`Files of ${shortOid(revision.revision)}`}>
                    {revision.files.map((file) => {
                        const old = oldOf(file);
                        const diffable = canDiff(file);
                        const showing = openFile?.path !== file.path ? null : openFile.diff && diffable ? "diff" : "file";
                        const show = (diff: boolean) => setOpenFile({ rev: revision.revision, path: file.path, diff });
                        return (
                            <StoredFileRow
                                key={file.path}
                                name={file.path}
                                file={file}
                                href={blobUrl(file.sha256, baseName(file.path))}
                                open={showing !== null}
                                // From its change, the name goes to the file itself.
                                onOpenChange={(next) => (next || showing === "diff" ? show(false) : closeFile())}
                                text={viewable(file)}
                                tag={
                                    !changed.includes(file) ? null : diffable ? (
                                        <Badge title="Diff with the previous revision" pressed={showing === "diff"} onPressedChange={(on) => (on ? show(true) : closeFile())}>
                                            changed
                                        </Badge>
                                    ) : (
                                        <Badge title="Not text, so no diff to show">changed</Badge>
                                    )
                                }
                            >
                                {showing === "diff" && old ? <InlineDiff before={old} after={file} /> : <InlineFile name={file.path} file={file} text={viewable(file)} tooLarge={textual(file)} onClose={closeFile} />}
                            </StoredFileRow>
                        );
                    })}
                </List>
            ) : null}
        </article>
    );
}

function InlineDiff({ before, after }: { before: ModelFile; after: ModelFile }) {
    const old = useStoredText(before, before.path);
    const next = useStoredText(after, after.path);
    const error = old?.error ?? next?.error;
    return (
        <InlinePanel name={after.path} file={after} what="The change since the previous revision" onClose={closeFile}>
            {error ? (
                <ErrorState error={error} />
            ) : old?.text != null && next?.text != null ? (
                <TextDiff name={after.path} before={old.text} after={next.text} />
            ) : (
                <Skeleton lines={8} />
            )}
        </InlinePanel>
    );
}
