import type { ItemSummary } from "../api/types";
import { formatBytes, plural } from "../lib/format";
import { itemBytes } from "../lib/status";
import { Meta, When } from "./ui";

/**
 * The item's one meta line, the same on every tab and view: note · snapshots or revisions · size on
 * disk · last copy. It truncates; the note's full text is in its tooltip.
 */
export function ItemFacts({ item, className }: { item: ItemSummary; className?: string }) {
    const bytes = itemBytes(item);
    return (
        <Meta className={className ? `item-facts ${className}` : "item-facts"}>
            {item.note ? (
                <span className="item-facts-note" title={item.note}>
                    {item.note}
                </span>
            ) : null}
            <span>{plural(item.versions, item.kind === "github" ? "snapshot" : "revision")}</span>
            {bytes > 0 ? (
                <span className="item-facts-size" title={item.kind === "github" ? `git ${formatBytes(item.git_bytes)} · release files ${formatBytes(item.stored_bytes)}` : "Every kept revision's files, compressed and shared"}>
                    {formatBytes(bytes)} on disk
                </span>
            ) : null}
            <span>{item.last_success_at ? <When at={item.last_success_at} prefix="last copy " /> : "never copied"}</span>
        </Meta>
    );
}
