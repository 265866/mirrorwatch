import type { ReactNode } from "react";
import type { StoredFile } from "../api/types";
import { formatBytes, formatSaving } from "../lib/format";
import { Link } from "../lib/router";
import { IconDownload, IconFile, IconFileArchive } from "./icons";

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

/**
 * A stored release or model file. Its name opens the inline panel under the row: the text for a
 * text file (`open.text`), otherwise the file's facts. The download icon always downloads. Size and
 * the icon sit in fixed columns, so they line up from row to row. `tag` follows the name, such as
 * "changed".
 */
export function DownloadRow({
    name,
    file,
    href,
    open,
    tag,
    children,
}: {
    name: string;
    file: StoredFile;
    href: string;
    open: { onClick: () => void; pressed: boolean; text: boolean };
    tag?: ReactNode;
    children?: ReactNode;
}) {
    const saving = formatSaving(file.size, file.stored_size, file.compressed);
    const download = name.split("/").pop() ?? name;
    const action = open.text ? `View ${name}` : `Details of ${name}`;
    return (
        <div className="file-item">
            <div className={open.pressed ? "file-row download-row active" : "file-row download-row"}>
                <span className="file-icon">{fileIcon(name)}</span>
                <span className="file-name-cell">
                    <button
                        type="button"
                        className="file-name row-link"
                        onClick={open.onClick}
                        aria-expanded={open.pressed}
                        aria-label={action}
                        title={`${action}\nsha256 ${file.sha256}\n${saving ?? "stored as is"}`}
                    >
                        {name}
                    </button>
                    {tag}
                </span>
                <span className="file-size">{formatBytes(file.size)}</span>
                <span className="file-actions">
                    <a className="btn icon sm ghost" href={href} download={download} aria-label={`Download ${name}`} title={`Download ${download}`}>
                        <IconDownload size={14} />
                    </a>
                </span>
            </div>
            {children}
        </div>
    );
}
