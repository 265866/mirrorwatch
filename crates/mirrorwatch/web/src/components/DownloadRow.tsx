import type { ReactNode } from "react";
import type { StoredFile } from "../api/types";
import { formatBytes, formatSaving } from "../lib/format";
import { IconDownload, IconFile, IconFileArchive } from "./icons";

const ARCHIVE = /\.(zip|tar|gz|tgz|xz|bz2|zst|7z|rar|deb|rpm|dmg|msi|exe|appimage|safetensors|bin|gguf|pt|onnx)$/i;

/**
 * One stored file. The whole row downloads it; the size is the one fact shown, with the stored
 * size and hash in its tooltip. `actions` sit above the row link, such as View and Diff.
 */
export function DownloadRow({
    name,
    file,
    href,
    actions,
    children,
}: {
    name: string;
    file: StoredFile;
    href: string;
    actions?: ReactNode;
    /** Shown under the row, such as an open file. */
    children?: ReactNode;
}) {
    const saving = formatSaving(file.size, file.stored_size, file.compressed);
    const download = name.split("/").pop() ?? name;
    const details = [formatBytes(file.size), saving ?? "stored as is", `sha256 ${file.sha256}`].join(" · ");
    return (
        <div className="download-item">
            <div className="download-row">
                <span className="download-icon" aria-hidden="true">
                    {ARCHIVE.test(name) ? <IconFileArchive size={16} /> : <IconFile size={16} />}
                </span>
                <span className="download-text">
                    <a className="download-name row-link" href={href} download={download} title={details}>
                        {name}
                    </a>
                    <span className="download-meta">{formatBytes(file.size)}</span>
                </span>
                {actions ? <span className="download-actions">{actions}</span> : null}
                <span className="download-go" aria-hidden="true">
                    <IconDownload size={15} />
                </span>
            </div>
            {children}
        </div>
    );
}
