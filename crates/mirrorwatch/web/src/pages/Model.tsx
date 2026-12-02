import { useEffect, useState } from "react";
import { blobUrl, getText } from "../api/client";
import type { ModelFile, ModelRevision } from "../api/types";
import { FileView } from "../components/LazyDiff";
import { IconDownload } from "../components/icons";
import { ErrorRow, Section, SkeletonRows, Tag } from "../components/ui";
import { formatAgo, formatBytes, formatDateTime, formatSaving } from "../lib/format";
import { useNow } from "../lib/useApi";
import type { ModelDetail } from "./Item";

const VIEWABLE_MAX = 1_000_000;
const TEXT_EXTENSIONS = /\.(json|md|txt|yaml|yml|py|jinja|toml|cfg|ini|csv|tsv|model\.card)$/i;
const TEXT_NAMES = new Set(["README", "LICENSE", "LICENSE.txt", "NOTICE", ".gitattributes", "USE_POLICY"]);

function viewable(file: ModelFile) {
    const base = file.path.split("/").pop() ?? file.path;
    return file.size <= VIEWABLE_MAX && (TEXT_EXTENSIONS.test(base) || TEXT_NAMES.has(base));
}

export function RevisionsTab({ item }: { item: ModelDetail }) {
    if (item.revisions.length === 0) return <p className="card empty">No revisions yet</p>;
    return (
        <>
            {item.revisions.map((revision, index) => (
                <Revision key={revision.revision} revision={revision} newest={index === 0} />
            ))}
        </>
    );
}

function Revision({ revision, newest }: { revision: ModelRevision; newest: boolean }) {
    const now = useNow();
    const [open, setOpen] = useState<string | null>(null);
    const total = revision.files.reduce((sum, file) => sum + file.size, 0);
    const stored = revision.files.reduce((sum, file) => sum + file.stored_size, 0);
    return (
        <Section
            title={<span className="mono" style={{ fontSize: "var(--fs-body)" }}>{revision.revision.slice(0, 12)}</span>}
            caption={
                <span title={formatDateTime(revision.first_seen_at)}>
                    first seen {formatAgo(revision.first_seen_at, now)} · {revision.files.length} files · {formatBytes(total)}
                    {stored !== total ? `, ${formatBytes(stored)} stored` : ""}
                </span>
            }
            action={
                <>
                    {newest ? <Tag tone="info">newest</Tag> : null}
                    {revision.completed_at ? <Tag tone="ok">complete</Tag> : <Tag tone="warning">incomplete</Tag>}
                </>
            }
        >
            <div className="table-scroll">
                <table className="table files">
                    <colgroup>
                                    <col />
                                    <col className="col-size" />
                                    <col className="col-size" />
                                    <col className="col-zstd" />
                                    <col className="col-actions" />
                                </colgroup>
                                <thead>
                        <tr>
                            <th scope="col">File</th>
                            <th scope="col" className="numeric">
                                Size
                            </th>
                            <th scope="col" className="numeric hide-narrow">
                                Stored
                            </th>
                            <th scope="col" className="hide-narrow">
                                zstd
                            </th>
                            <th scope="col">
                                <span className="visually-hidden">Actions</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {revision.files.map((file) => {
                            const saving = formatSaving(file.size, file.stored_size, file.compressed);
                            const name = file.path.split("/").pop() ?? file.path;
                            return (
                                <tr key={file.path}>
                                    <td className="wrap mono" title={`sha256 ${file.sha256}`}>
                                        {file.path}
                                    </td>
                                    <td className="numeric">{formatBytes(file.size)}</td>
                                    <td className="numeric hide-narrow muted">{formatBytes(file.stored_size)}</td>
                                    <td className="hide-narrow">
                                        {saving ? <span className="tone-ok">{saving}</span> : <span className="faint">as is</span>}
                                    </td>
                                    <td>
                                        <div className="row-actions">
                                            {viewable(file) ? (
                                                <button
                                                    type="button"
                                                    className="btn sm"
                                                    aria-expanded={open === file.path}
                                                    onClick={() => setOpen(open === file.path ? null : file.path)}
                                                >
                                                    {open === file.path ? "Hide" : "View"}
                                                </button>
                                            ) : null}
                                            <a className="btn sm" href={blobUrl(file.sha256, name)} download={name}>
                                                <IconDownload size={12} />
                                                <span className="visually-hidden">Download {file.path}</span>
                                            </a>
                                        </div>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            {open ? <InlineFile file={revision.files.find((file) => file.path === open)} /> : null}
        </Section>
    );
}

function InlineFile({ file }: { file: ModelFile | undefined }) {
    const url = file ? blobUrl(file.sha256, file.path.split("/").pop() ?? file.path, true) : null;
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
    if (!file) return null;
    const current = state?.url === url ? state : null;
    return (
        <div className="inline-viewer">
            <div className="file-head">
                <span className="path">{file.path}</span>
            </div>
            {current?.error ? (
                <ErrorRow message={current.error} />
            ) : current?.text != null ? (
                <FileView name={file.path} contents={current.text} />
            ) : (
                <SkeletonRows rows={4} />
            )}
        </div>
    );
}
