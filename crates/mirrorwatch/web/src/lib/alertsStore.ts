import { useEffect, useSyncExternalStore } from "react";
import { api, get } from "../api/client";
import type { Alert, Alerts } from "../api/types";

/**
 * `GET /api/alerts`, shared by the Alerts page and the nav badge, which counts alerts newer than
 * the newest one the owner has seen. The service keeps that marker, so every device agrees.
 */
interface State {
    data: Alert[] | null;
    error: string | null;
    loading: boolean;
    updatedAt: number | null;
    /** The id of the newest alert seen on any device; 0 when none. */
    seen: number;
}

const POLL_MS = 60_000;
/** Where a browser kept its own marker before the service did: the newest seen alert's time, in epoch ms. */
const LEGACY_SEEN_KEY = "mirrorwatch.alertsSeen";

let state: State = { data: null, error: null, loading: false, updatedAt: null, seen: 0 };
/** The marker as the service last confirmed it, to fall back to when a move forward fails. */
let confirmed = 0;
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let legacyChecked = false;

function set(next: Partial<State>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
}

function confirm(seen: number) {
    confirmed = Math.max(confirmed, seen);
    set({ seen: Math.max(state.seen, confirmed) });
}

/** Asks the service to move the marker to `through`; the badge follows at once, and falls back if the service refuses. */
function moveSeen(through: number): Promise<void> {
    set({ seen: Math.max(state.seen, through) });
    return api.markAlertsSeen(through).then(
        (answer) => confirm(answer.seen_through),
        () => set({ seen: confirmed }),
    );
}

/**
 * Sends a marker this browser kept in localStorage before the service kept one, once, then deletes
 * it: the newest alert at or before that time counts as seen.
 */
function migrateLegacySeen(alerts: Alert[]) {
    if (legacyChecked) return;
    legacyChecked = true;
    let saved: string | null = null;
    try {
        saved = localStorage.getItem(LEGACY_SEEN_KEY);
    } catch {
        return;
    }
    if (saved === null) return;
    const seenAt = Number(saved) || 0;
    const through = Math.max(0, ...alerts.filter((alert) => Date.parse(alert.created_at) <= seenAt).map((alert) => alert.id));
    const forget = () => {
        try {
            localStorage.removeItem(LEGACY_SEEN_KEY);
        } catch {
            // Storage went away; nothing is left to migrate from it.
        }
    };
    if (through <= state.seen) {
        forget();
        return;
    }
    void moveSeen(through).then(() => {
        if (confirmed >= through) forget();
        else legacyChecked = false;
    });
}

export function refreshAlerts(): Promise<void> {
    if (inFlight) return inFlight;
    set({ loading: true });
    inFlight = get<Alerts>("/api/alerts")
        .then(
            (body) => {
                set({ data: body.alerts, error: null, loading: false, updatedAt: Date.now() });
                confirm(body.seen_through);
                migrateLegacySeen(body.alerts);
            },
            (error: unknown) => set({ error: error instanceof Error ? error.message : String(error), loading: false }),
        )
        .finally(() => {
            inFlight = null;
        });
    return inFlight;
}

/** Marks every alert shown so far as seen, on every device. */
export function markAlertsSeen() {
    const newest = Math.max(0, ...(state.data ?? []).map((alert) => alert.id));
    if (newest > state.seen) void moveSeen(newest);
}

export function unseenCount(data: Alert[] | null, seen: number) {
    return (data ?? []).filter((alert) => alert.id > seen).length;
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
        () => state,
    );
}

/** The id of the newest alert seen before this read of the store, for marking what is new on a visit. */
export function alertsSeenThrough() {
    return state.seen;
}
