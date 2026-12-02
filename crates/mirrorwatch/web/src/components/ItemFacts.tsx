import type { ItemSummary } from "../api/types";
import { Meta, When } from "./ui";

/**
 * The item's one meta line, the same on every tab and view: note · last copy. The note gives way
 * first; "last copy" never clips. A failing strip that already says "never copied" takes it alone.
 */
export function ItemFacts({ item, className }: { item: ItemSummary; className?: string }) {
    const failingStrip = item.consecutive_failures > 0 && item.availability !== "taken_down" && item.availability !== "gone";
    const copy = item.last_success_at ? <When at={item.last_success_at} prefix="last copy " /> : failingStrip ? null : "never copied";
    if (!item.note && !copy) return null;
    return (
        <Meta className={className ? `item-facts ${className}` : "item-facts"}>
            {item.note ? (
                <span className="item-facts-note" title={item.note}>
                    {item.note}
                </span>
            ) : null}
            {copy ? <span className="item-facts-copy">{copy}</span> : null}
        </Meta>
    );
}
