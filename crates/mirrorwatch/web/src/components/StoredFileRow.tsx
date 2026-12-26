import { formatBytes, IconButton, IconDownload, ListRow } from "pergola";
import type { ReactNode } from "react";
import type { StoredFile } from "../api/types";
import { baseName, storedAs } from "../lib/format";
import { IconFile, IconFileArchive } from "./icons";

const ARCHIVE = /\.(zip|tar|gz|tgz|xz|bz2|zst|7z|rar|deb|rpm|dmg|msi|exe|appimage|safetensors|bin|gguf|pt|onnx)$/i;

/**
 * A stored release or model file. Its name opens `children` under the row: the text of a text file,
 * otherwise the file's facts. The download button always downloads.
 */
export function StoredFileRow({ name, file, href, open, onOpenChange, text, tag, children }: { name: string; file: StoredFile; href: string; open: boolean; onOpenChange: (open: boolean) => void; text: boolean; tag?: ReactNode; children: ReactNode }) {
    const action = text ? "View" : "Details of";
    return (
        <ListRow
            start={ARCHIVE.test(name) ? <IconFileArchive size={15} /> : <IconFile size={15} />}
            title={
                <span title={`${action} ${name}\nsha256 ${file.sha256}\nstored ${storedAs(file)}`}>
                    <span className="pg-sr-only">{action} </span>
                    {name}
                </span>
            }
            tags={tag}
            end={formatBytes(file.size)}
            actions={<IconButton size="sm" label={`Download ${name}`} icon={<IconDownload size={14} />} href={href} download={baseName(name)} />}
            open={open}
            onOpenChange={onOpenChange}
            more={<>{children}</>}
        />
    );
}
