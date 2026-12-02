import type { ReactNode } from "react";
import type { StoredFile } from "../api/types";
import { formatBytes, formatSaving } from "../lib/format";
import { IconDownload, IconFile, IconFileArchive } from "./icons";

const ARCHIVE = /\.(zip|tar|gz|tgz|xz|bz2|zst|7z|rar|deb|rpm|dmg|msi|exe|appimage|safetensors|bin|gguf|pt|onnx)$/i;

/** One stored file: icon, name, "1.4 MB · stored 163 B (zstd −88%)", and a Download button that stays visible. */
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
    /** Buttons before Download, such as View. */
    actions?: ReactNode;
    /** Shown under the row, such as an open file. */
    children?: ReactNode;
}) {
    const saving = formatSaving(file.size, file.stored_size, file.compressed);
    const download = name.split("/").pop() ?? name;
    return (
        <div className="download-item">
            <div className="download-row">
                <span className="download-icon">{ARCHIVE.test(name) ? <IconFileArchive size={16} /> : <IconFile size={16} />}</span>
                <span className="download-text">
                    <span className="download-name" title={`sha256 ${file.sha256}`}>
                        {name}
                    </span>
                    <span className="download-meta">
                        {formatBytes(file.size)}
                        {saving ? ` · stored ${formatBytes(file.stored_size)} (zstd ${saving})` : null}
                    </span>
                </span>
                <span className="download-actions">
                    {actions}
                    <a className="btn sm" href={href} download={download} aria-label={`Download ${name}`} title={`Download ${name}`}>
                        <IconDownload size={14} />
                        <span className="hide-phone">Download</span>
                    </a>
                </span>
            </div>
            {children}
        </div>
    );
}
