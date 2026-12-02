import { useEffect, useSyncExternalStore } from "react";
import { get } from "../api/client";
import type { Alert } from "../api/types";

/**
 * `GET /api/alerts`, shared by the Alerts page and the nav badge, which counts alerts newer than
 * the owner's last visit to the page. That visit is kept in localStorage, per browser.
 */
interface State {
    data: Alert[] | null;
    error: string | null;
    loading: boolean;
    updatedAt: number | null;
    /** The newest alert time the owner has seen, as epoch ms; 0 when never. */
    seen: number;
}

const POLL_MS = 60_000;
const SEEN_KEY = "mirrorwatch.alertsSeen";

function readSeen() {
    try {
        return Number(localStorage.getItem(SEEN_KEY) ?? 0) || 0;
    } catch {
        return 0;
    }
}

let state: State = { data: null, error: null, loading: false, updatedAt: null, seen: readSeen() };
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;

function set(next: Partial<State>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
}

export function refreshAlerts(): Promise<void> {
    if (inFlight) return inFlight;
    set({ loading: true });
    inFlight = get<Alert[]>("/api/alerts")
        .then(
            (data) => set({ data, error: null, loading: false, updatedAt: Date.now() }),
            (error: unknown) => set({ error: error instanceof Error ? error.message : String(error), loading: false }),
        )
        .finally(() => {
            inFlight = null;
        });
    return inFlight;
}

/** Marks every alert shown so far as seen. */
export function markAlertsSeen() {
    const newest = Math.max(0, ...(state.data ?? []).map((alert) => Date.parse(alert.created_at)));
    if (newest <= state.seen) return;
    try {
        localStorage.setItem(SEEN_KEY, String(newest));
    } catch {
        // Not kept across reloads; the badge still clears for this tab.
    }
    set({ seen: newest });
}

export function unseenCount(data: Alert[] | null, seen: number) {
    return (data ?? []).filter((alert) => Date.parse(alert.created_at) > seen).length;
}

let started = false;
function start() {
    if (started) return;
    started = true;
    void refreshAlerts();
    window.setInterval(() => {
        if (document.visibilityState === "visible") void refreshAlerts();
    }, POLL_MS);
}

export function useAlerts() {
    useEffect(start, []);
    return useSyncExternalStore(
        (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        () => state,
    );
}

/** The newest alert time seen before this read of the store, for marking what is new on a visit. */
export function alertsSeenAt() {
    return state.seen;
}
