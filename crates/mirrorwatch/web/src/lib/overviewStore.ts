import { useEffect, useSyncExternalStore } from "react";
import { get } from "../api/client";
import type { Overview } from "../api/types";

/**
 * One poll of `GET /api/overview` that the shell's nav badge and the Overview page share, so the
 * page doesn't read it twice.
 */
interface State {
    data: Overview | null;
    error: string | null;
    loading: boolean;
    updatedAt: number | null;
}

const POLL_MS = 30_000;
let state: State = { data: null, error: null, loading: false, updatedAt: null };
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;

function set(next: Partial<State>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
}

export function refreshOverview(): Promise<void> {
    if (inFlight) return inFlight;
    set({ loading: true });
    inFlight = get<Overview>("/api/overview")
        .then(
            (data) => set({ data, error: null, loading: false, updatedAt: Date.now() }),
            (error: unknown) => set({ error: error instanceof Error ? error.message : String(error), loading: false }),
        )
        .finally(() => {
            inFlight = null;
        });
    return inFlight;
}

let started = false;
function start() {
    if (started) return;
    started = true;
    void refreshOverview();
    window.setInterval(() => {
        if (document.visibilityState === "visible") void refreshOverview();
    }, POLL_MS);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") void refreshOverview();
    });
}

export function useOverview() {
    useEffect(start, []);
    return useSyncExternalStore(
        (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        () => state,
    );
}
