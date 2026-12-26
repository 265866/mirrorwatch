import { IconBox, StatusLabel } from "pergola";
import type { ReactNode } from "react";
import type { ItemSummary, Kind } from "../api/types";
import { itemStatus, KIND_LABEL, type Tone } from "../lib/status";
import { IconGithub } from "./icons";

/**
 * A status in the app's own tones. "Up" and "Not checked" are quiet and a problem is a filled pill, so
 * only what needs the owner stands out. An item that is gone has a color no other status uses.
 */
export function ToneLabel({ tone, title, children }: { tone: Tone; title?: string; children: ReactNode }) {
    if (tone === "gone")
        return (
            <StatusLabel tone="neutral" look="pill" color="var(--gone)" title={title}>
                {children}
            </StatusLabel>
        );
    return (
        <StatusLabel tone={tone} title={title}>
            {children}
        </StatusLabel>
    );
}

export function ItemStatus({ item }: { item: ItemSummary }) {
    const { tone, word, label } = itemStatus(item);
    return (
        <ToneLabel tone={tone} title={label === word ? undefined : label}>
            {word}
        </ToneLabel>
    );
}

export function KindIcon({ kind, size = 16 }: { kind: Kind; size?: number }) {
    const Icon = kind === "github" ? IconGithub : IconBox;
    return (
        <span className="kind-icon" role="img" aria-label={KIND_LABEL[kind]} title={KIND_LABEL[kind]}>
            <Icon size={size} />
        </span>
    );
}
