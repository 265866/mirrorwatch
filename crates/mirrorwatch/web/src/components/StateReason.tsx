import { IconExternalLink } from "pergola";
import type { ItemSummary } from "../api/types";

const TAKEDOWN = /^Reason:\s*([^.]+?)\.?\s*(?:Notice:\s*(\S+?))?\.?\s*$/i;

/**
 * A check's error without what the row already says: "GitHub answered 502 Bad Gateway for
 * bigcorp/sdk" on bigcorp/sdk's own row reads "502 Bad Gateway".
 */
export function cleanError(error: string, name: string) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const text = error
        .replace(/^(?:GitHub|Hugging Face) answered\s+/i, "")
        .replace(new RegExp(`\\s+(?:for|of|on)\\s+${escaped}\\b`, "gi"), "")
        .replace(new RegExp(`^${escaped}:?\\s+`, "i"), "")
        .trim();
    return text || error;
}

/** The words for an item's state, the same on the Overview, the item banner and Alerts. */
export function stateSentence(item: Pick<ItemSummary, "name" | "availability" | "availability_detail" | "consecutive_failures" | "last_error" | "last_success_at">) {
    if (item.availability === "taken_down") return item.availability_detail ?? "Taken down upstream";
    if (item.availability === "gone") return item.availability_detail ?? (item.last_success_at ? "Deleted upstream" : "Not found upstream");
    if (item.consecutive_failures > 0) return item.last_error ? cleanError(item.last_error, item.name) : "The last check failed";
    return null;
}

/**
 * A takedown's "Reason: dmca. Notice: https://…/2026-12-01-streamgrab.md" as "DMCA · 2026-12-01-streamgrab.md ↗",
 * keeping the part of the link that tells notices apart; with `notice` false, only "DMCA". Any other text shows as is, with its links.
 */
export function ReasonText({ text, notice: showNotice = true }: { text: string; notice?: boolean }) {
    const match = TAKEDOWN.exec(text.trim());
    if (!match?.[1]) return <LinkedText text={text} />;
    const reason = match[1].trim();
    const label = reason.length <= 6 ? reason.toUpperCase() : reason;
    const notice = match[2];
    const noticeName = notice ? decodeURIComponent(notice.split(/[?#]/)[0]?.split("/").filter(Boolean).pop() ?? "notice") : null;
    return (
        <>
            {label}
            {notice && showNotice ? (
                <>
                    {" · "}
                    <a className="link" href={notice} target="_blank" rel="noreferrer noopener" title={notice}>
                        {noticeName} <IconExternalLink className="inline-icon" size={11} />
                    </a>
                </>
            ) : null}
        </>
    );
}

const URL_PATTERN = /(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)])/g;

/** Text with its URLs as links, such as a takedown's `Reason: dmca. Notice: https://…`. */
function LinkedText({ text }: { text: string }) {
    return text.split(URL_PATTERN).map((part, index) =>
        index % 2 === 1 ? (
            <a key={index} className="link" href={part} target="_blank" rel="noreferrer noopener">
                {part.replace(/^https?:\/\//, "")}
            </a>
        ) : (
            part
        ),
    );
}
