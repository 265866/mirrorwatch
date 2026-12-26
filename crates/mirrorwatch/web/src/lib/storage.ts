import { toast } from "pergola";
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
    /** What was typed, by field. A field that was never touched follows the service. */
    edits: Partial<StorageDraft>;
    /** What is on its way to the service. */
    sent: StorageDraft | null;
    error: string | null;
}

const NOTHING: Work = { edits: {}, sent: null, error: null };
const work = session(NOTHING);

const FIELDS = ["mode", "endpoint", "bucket", "region", "prefix", "upload_mbps"] as const;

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

/** The form over the service's settings. It is `changed` when it holds something that is neither saved nor on its way. */
export function useStorageDraft(settings: StorageSettings) {
    const { edits, sent, error } = work.use();
    const saved = toDraft(settings);
    const draft = { ...saved, ...edits };
    const base = sent ?? saved;
    return { draft, changed: FIELDS.some((key) => draft[key] !== base[key]), saving: sent !== null, error };
}

export function editStorage(change: Partial<StorageDraft>) {
    work.set({ ...work.get(), edits: { ...work.get().edits, ...change }, error: null });
}

/** Drops what isn't on its way to the service. */
export function discardStorage() {
    const { sent } = work.get();
    work.set({ edits: sent ?? {}, sent, error: null });
}

export function saveStorage(draft: StorageDraft, limit: number) {
    if (work.get().sent) return;
    const sent = { ...draft, upload_mbps: String(limit) };
    work.set({ edits: sent, sent, error: null });
    void inTurn("storage", async () => {
        const settings = { ...sent, upload_mbps: limit };
        try {
            await api.saveStorage(settings);
            const { edits } = work.get();
            work.set({ ...NOTHING, edits: Object.fromEntries(Object.entries(edits).filter(([key, value]) => sent[key as keyof StorageDraft] !== value)) });
            storage.confirm((answer) => ({ ...answer, settings }));
            overview.changed();
            toast({ tone: "ok", title: "Storage settings saved" });
        } catch (error) {
            work.set({ ...work.get(), sent: null, error: errorText(error) });
            storage.changed();
            if (!isOpen("/settings")) toast({ tone: "danger", title: "Storage settings weren't saved", detail: errorText(error) });
        }
    });
}

/** Whether a save is under way, which closing the tab would leave unknown. */
export const useIsSavingStorage = () => work.use().sent !== null;

const WHOLE = /^\d+(?:\.\d+)?(?:e\+?\d+)?$/i;

/** Reads a whole number, also as "14.0" or "1e2", as the browser's own number field did. Null for anything else. */
export function readWhole(text: string, max: number): number | null {
    const typed = text.trim();
    const value = Number(typed);
    return WHOLE.test(typed) && Number.isInteger(value) && value <= max ? value : null;
}
