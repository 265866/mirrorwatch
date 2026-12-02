import type { ReactNode } from "react";
import type { ItemSummary } from "../api/types";
import { formatBytes, plural } from "../lib/format";
import { itemBytes } from "../lib/status";
import { Meta, When } from "./ui";

/** Snapshots or revisions, size on disk, last copy: the same for both kinds and on every view. */
export function itemFacts(item: ItemSummary): ReactNode[] {
    const list: ReactNode[] = [plural(item.versions, item.kind === "github" ? "snapshot" : "revision")];
    const bytes = itemBytes(item);
    if (bytes > 0) {
        list.push(
            <span key="size" title={item.kind === "github" ? `git ${formatBytes(item.git_bytes)} · release files ${formatBytes(item.stored_bytes)}` : "Every kept revision's files, compressed and shared"}>
                {formatBytes(bytes)} on disk
            </span>,
        );
    }
    list.push(item.last_success_at ? <When key="copy" at={item.last_success_at} prefix="last copy " /> : "never copied");
    return list;
}

export function ItemFacts({ item, className }: { item: ItemSummary; className?: string }) {
    return (
        <Meta className={className}>
            {itemFacts(item).map((fact, index) => (
                <span key={index}>{fact}</span>
            ))}
        </Meta>
    );
}

/** The item's description, first on its root view like GitHub's About; on a phone, with the facts the header has no room for. */
export function About({ item }: { item: ItemSummary }) {
    return (
        <div className="about-block">
            {item.note ? <p className="about">{item.note}</p> : null}
            <ItemFacts item={item} className="about-facts" />
        </div>
    );
}
