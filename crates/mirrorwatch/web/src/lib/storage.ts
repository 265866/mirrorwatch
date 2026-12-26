import { toast } from "pergola";
import { useLayoutEffect } from "react";
import { api, errorText } from "../api/client";
import type { StorageMode, StorageSettings } from "../api/types";
import { resource } from "./data";
import { overview } from "./overview";
import { inTurn, isOpen, session } from "./session";

export const storage = resource(api.storage, 15_000);

/** The form's fields, as text. */
export interface StorageDraft {
    mode: StorageMode;
    endpoint: string;
    bucket: string;
    region: string;
    prefix: string;
    upload_mbps: string;
}

interface Work {
    /** The fields that differ from the ones on their way, or else from the service's. The others follow those. */
    edits: Partial<StorageDraft>;
    /** The fields on their way to the service. */
    sent: Partial<StorageDraft> | null;
    error: string | null;
}

const NOTHING: Work = { edits: {}, sent: null, error: null };
const work = session(NOTHING);

export function toDraft(settings: StorageSettings): StorageDraft {
    return {
        mode: settings.mode,
        endpoint: settings.endpoint ?? "",
        bucket: settings.bucket ?? "",
        region: settings.region ?? "",
        prefix: settings.prefix,
        upload_mbps: String(settings.upload_mbps),
    };
}

/** The fields of `edits` that say something else than `base`. */
const changesTo = (base: StorageDraft, edits: Partial<StorageDraft>): Partial<StorageDraft> => Object.fromEntries(Object.entries(edits).filter(([key, value]) => base[key as keyof StorageDraft] !== value));

/** The form over the service's settings. It is `changed` when it holds something that is neither saved nor on its way. */
export function useStorageDraft(settings: StorageSettings) {
    const { edits, sent, error } = work.use();
    // An edit that the service turns out to hold is done, so it follows the service again.
    useLayoutEffect(() => {
        const now = work.get();
        const edits = changesTo({ ...toDraft(settings), ...now.sent }, now.edits);
        const left = Object.keys(edits).length;
        if (left < Object.keys(now.edits).length) work.set({ ...now, edits, error: left > 0 ? now.error : null });
    }, [settings]);
    const base = { ...toDraft(settings), ...sent };
    return { draft: { ...base, ...edits }, changed: Object.keys(changesTo(base, edits)).length > 0, saving: sent !== null, error };
}

/** Edits the form that shows `settings`. */
export function editStorage(settings: StorageSettings, change: Partial<StorageDraft>) {
    const { edits, sent } = work.get();
    work.set({ sent, edits: changesTo({ ...toDraft(settings), ...sent }, { ...edits, ...change }), error: null });
}

/** Drops what isn't on its way to the service. */
export function discardStorage() {
    work.set({ ...work.get(), edits: {}, error: null });
}

/** Saves the fields that differ from `settings`, which the form shows. The service takes all of them at once. */
export function saveStorage(settings: StorageSettings, draft: StorageDraft, limit: number) {
    if (work.get().sent) return;
    const sent = changesTo(toDraft(settings), { ...draft, upload_mbps: String(limit) });
    work.set({ edits: {}, sent, error: null });
    void inTurn("storage", async () => {
        try {
            const next = { ...toDraft((await storage.fresh()).settings), ...sent };
            const settings = { ...next, upload_mbps: Number(next.upload_mbps) };
            await api.saveStorage(settings);
            work.set({ ...work.get(), sent: null });
            storage.confirm((answer) => ({ ...answer, settings }));
            overview.changed();
            toast({ tone: "ok", title: "Storage settings saved" });
        } catch (error) {
            work.set({ edits: { ...sent, ...work.get().edits }, sent: null, error: errorText(error) });
            storage.changed();
            if (!isOpen("/settings")) toast({ tone: "danger", title: "Storage settings weren't saved", detail: errorText(error) });
        }
    });
}

/** Whether a save is under way, which closing the tab would leave unknown. */
export const useIsSavingStorage = () => work.use().sent !== null;

const WHOLE = /^\+?\d+(?:\.0*)?(?:e\+?\d+)?$/i;

/** Reads a whole number, also as "+7", "14.0" or "1e2". Null for anything else, so nothing is rounded. */
export function readWhole(text: string, max: number): number | null {
    const typed = text.trim();
    const value = Number(typed);
    return WHOLE.test(typed) && Number.isInteger(value) && value <= max ? value : null;
}
