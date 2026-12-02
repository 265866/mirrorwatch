import type { ReactNode } from "react";
import type { StoredFile } from "../api/types";
import { formatBytes, formatSaving } from "../lib/format";
import { Link } from "../lib/router";
import { IconDownload, IconFile, IconFileArchive } from "./icons";
import { CopyButton } from "./ui";

const ARCHIVE = /\.(zip|tar|gz|tgz|xz|bz2|zst|7z|rar|deb|rpm|dmg|msi|exe|appimage|safetensors|bin|gguf|pt|onnx)$/i;

export function fileIcon(name: string) {
    return ARCHIVE.test(name) ? <IconFileArchive size={15} /> : <IconFile size={15} />;
}

/**
 * The one file row, for the code tree, release files and model files: icon · name · details ·
 * size · actions, at one height. The name's link covers the whole row.
 */
export function FileRow({
    icon,
    name,
    href,
    download,
    title,
    details,
    size,
    actions,
    children,
}: {
    icon: ReactNode;
    name: ReactNode;
    /** An app route, or a file URL when `download` is set. Without one the row is plain text. */
    href?: string;
    download?: string;
    title?: string;
    /** Between the name and the size, such as the short sha256. */
    details?: ReactNode;
    size?: ReactNode;
    actions?: ReactNode;
    /** Shown under the row, such as an open file. */
    children?: ReactNode;
}) {
    const link = !href ? (
        <span className="file-name muted">{name}</span>
    ) : download !== undefined ? (
        <a className="file-name row-link" href={href} download={download} title={title}>
            {name}
        </a>
    ) : (
        <Link className="file-name row-link" href={href} title={title} data-row>
            {name}
        </Link>
    );
    return (
        <div className="file-item">
            <div className={href ? "file-row" : "file-row static"}>
                <span className="file-icon">{icon}</span>
                {link}
                <span className="file-details">{details}</span>
                <span className="file-size">{size}</span>
                <span className="file-actions">{actions}</span>
            </div>
            {children}
        </div>
    );
}

/** A stored release or model file: the row downloads it, and shows its size and short sha256. */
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
    children?: ReactNode;
}) {
    const saving = formatSaving(file.size, file.stored_size, file.compressed);
    const download = name.split("/").pop() ?? name;
    return (
        <FileRow
            icon={fileIcon(name)}
            name={name}
            href={href}
            download={download}
            title={`Download ${download} · ${saving ?? "stored as is"}`}
            details={
                <span className="sha">
                    <span className="hash hide-phone" title={`sha256 ${file.sha256}`}>
                        {file.sha256.slice(0, 12)}
                    </span>
                    <CopyButton value={file.sha256} label={`Copy sha256 of ${download}`} />
                </span>
            }
            size={formatBytes(file.size)}
            actions={
                <>
                    {actions}
                    <span className="download-go" aria-hidden="true">
                        <IconDownload size={15} />
                    </span>
                </>
            }
        >
            {children}
        </FileRow>
    );
}
