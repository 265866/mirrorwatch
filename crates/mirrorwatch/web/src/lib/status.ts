import type { ItemSummary, Kind } from "../api/types";

export type Tone = "ok" | "warning" | "danger" | "info";

/** Failures in a row before an item needs attention, as the service alerts at the third. */
export const FAILURE_ALERT_THRESHOLD = 3;

export interface ItemStatus {
    label: string;
    tone: Tone;
    /** Sorts the overview: what needs attention first. */
    rank: number;
    attention: boolean;
}

export function itemStatus(item: ItemSummary): ItemStatus {
    if (item.availability === "taken_down") return { label: "Taken down", tone: "danger", rank: 0, attention: true };
    if (item.availability === "gone") return { label: "Gone", tone: "danger", rank: 1, attention: true };
    if (item.consecutive_failures > 0) {
        const attention = item.consecutive_failures >= FAILURE_ALERT_THRESHOLD;
        return {
            label: item.consecutive_failures === 1 ? "Failed once" : `Failing ×${item.consecutive_failures}`,
            tone: "warning",
            rank: attention ? 2 : 3,
            attention,
        };
    }
    if (item.availability === "unknown") return { label: "Not checked", tone: "info", rank: 4, attention: false };
    return { label: "Up", tone: "ok", rank: 5, attention: false };
}

export function itemHref(kind: Kind, name: string) {
    return `/items/${kind}/${name}`;
}

export function upstreamUrl(kind: Kind, name: string) {
    return kind === "github" ? `https://github.com/${name}` : `https://huggingface.co/${name}`;
}

export const KIND_LABEL: Record<Kind, string> = { github: "GitHub", huggingface: "Hugging Face" };
