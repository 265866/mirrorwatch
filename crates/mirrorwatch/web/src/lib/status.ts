import type { ItemSummary, Kind } from "../api/types";
import { formatCount } from "pergola";

export type Tone = "ok" | "warning" | "danger" | "gone" | "neutral";

/** Failures in a row before an item needs attention, as the service alerts at the third. */
export const FAILURE_ALERT_THRESHOLD = 3;

export interface ItemStatus {
    /** With the failure count where it matters: "Failing · 7 checks in a row". */
    label: string;
    /** Without it, where a banner beside it gives the count: "Failing". */
    word: string;
    tone: Tone;
    /** Sorts the overview: what needs attention first. */
    rank: number;
    /** Counts toward the headline and the nav badge; an item no longer watched never does. */
    attention: boolean;
}

/** The one way a failure count reads, with the item's current count: "17 checks in a row". */
export function failureRun(count: number) {
    return `${formatCount(count, "check")} in a row`;
}

export function itemStatus(item: ItemSummary): ItemStatus {
    const status = baseStatus(item);
    return item.watched ? status : { ...status, attention: false };
}

/** `on_hold` as "On hold", for a state that only a newer service knows. */
const wordOf = (state: string) => state.charAt(0).toUpperCase() + state.slice(1).replaceAll("_", " ");

function baseStatus(item: ItemSummary): ItemStatus {
    if (item.availability === "taken_down") return { label: "Taken down", word: "Taken down", tone: "danger", rank: 0, attention: true };
    if (item.availability === "gone") return { label: "Gone", word: "Gone", tone: "gone", rank: 1, attention: true };
    if (item.consecutive_failures > 0) {
        const attention = item.consecutive_failures >= FAILURE_ALERT_THRESHOLD;
        return {
            label: `Failing · ${failureRun(item.consecutive_failures)}`,
            word: "Failing",
            tone: "warning",
            rank: attention ? 2 : 3,
            attention,
        };
    }
    if (item.availability === "available") return { label: "Up", word: "Up", tone: "ok", rank: 5, attention: false };
    const word = item.availability === "unknown" ? "Not checked" : wordOf(item.availability);
    return { label: word, word, tone: "neutral", rank: 4, attention: false };
}

export function itemHref(kind: Kind, name: string) {
    return `/items/${kind}/${name}`;
}

export function upstreamUrl(kind: Kind, name: string) {
    return kind === "github" ? `https://github.com/${name}` : `https://huggingface.co/${name}`;
}

export const KIND_LABEL: Record<Kind, string> = { github: "GitHub", huggingface: "Hugging Face" };

/** `github:owner/name` as its kind and name, or null for anything else. */
export function parseItemKey(key: string | null): { kind: Kind; name: string } | null {
    if (!key) return null;
    const match = /^(github|huggingface):(.+)$/.exec(key);
    if (!match?.[1] || !match[2]) return null;
    return { kind: match[1] === "github" ? "github" : "huggingface", name: match[2] };
}

/** What the item takes on disk: its git copy plus its kept release or model files. */
export function itemBytes(item: ItemSummary) {
    return item.git_bytes + item.stored_bytes;
}
