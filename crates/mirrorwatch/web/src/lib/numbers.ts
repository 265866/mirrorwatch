import { toast } from "pergola";
import { useLayoutEffect } from "react";
import { api, errorText } from "../api/client";
import type { Settings } from "../api/types";
import { overview } from "./overview";
import { inTurn, isOpen, session } from "./session";
import { watchlist } from "./watches";

/** What was typed for one number of the settings, until the service has it. */
export interface NumberDraft {
    text: string | null;
    /** The value on its way to the service, the newest of several. */
    sent: { value: number } | null;
    /** The value on screen was saved a moment ago. */
    saved: boolean;
    error: string | null;
}

type Key = keyof Settings;
export const NO_DRAFT: NumberDraft = { text: null, sent: null, saved: false, error: null };

const drafts = session<Partial<Record<Key, NumberDraft>>>({});

const SAVED_MS = 2500;
const at = (key: Key) => drafts.get()[key] ?? NO_DRAFT;
const update = (key: Key, change: Partial<NumberDraft>) => drafts.set({ ...drafts.get(), [key]: { ...at(key), ...change } });

/** The drafts over the service's settings. One that they turn out to hold is done, also when the answer to its save was lost. */
export function useNumbers(settings: Settings) {
    useLayoutEffect(() => {
        for (const key of Object.keys(drafts.get()) as Key[]) if (at(key).sent === null && at(key).text === String(settings[key])) update(key, { text: null, error: null });
    }, [settings]);
    return drafts.use();
}

export function typeNumber(key: Key, text: string) {
    const isSaved = at(key).sent === null && text === String(watchlist.get()?.settings[key]);
    update(key, { text: isSaved ? null : text, saved: false, error: null });
}

/** Saves one number. The service takes all of them at once. The same value again while it is on its way sends nothing. */
export function saveNumber(key: Key, label: string, value: number) {
    if (at(key).sent?.value === value) return;
    const mine = { value };
    update(key, { sent: mine, saved: false, error: null });
    /** Whether nothing else was typed or sent since. */
    const isLast = () => {
        const { sent, text } = at(key);
        return sent === mine && (text === null || (text.trim() !== "" && Number(text) === value));
    };
    const others = () => (at(key).sent === mine ? null : at(key).sent);
    void inTurn("settings", async () => {
        try {
            const next = { ...(await watchlist.fresh()).settings, [key]: value };
            await api.saveSettings(next);
            watchlist.confirm((list) => ({ ...list, settings: next }));
            overview.changed();
            if (isLast()) {
                update(key, { text: null, sent: null, saved: true });
                setTimeout(() => update(key, { saved: false }), SAVED_MS);
            } else update(key, { sent: others() });
        } catch (error) {
            update(key, { sent: others(), error: isLast() ? errorText(error) : null });
            if (!isOpen("/settings")) toast({ tone: "danger", title: `${label} wasn't saved`, detail: errorText(error) });
            watchlist.changed();
        }
    });
}

/** Whether closing the tab would lose a number that was typed. */
export function useUnsavedNumbers() {
    return Object.values(drafts.use()).some(({ text, sent }) => text !== null || sent !== null);
}
