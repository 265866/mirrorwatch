import { useEffect } from "react";
import { api } from "../api/client";
import type { Alert } from "../api/types";
import { type Read, resource } from "./data";
import { session } from "./session";

/** Shared by the Alerts page and the badge in the navigation, which counts the alerts newer than the newest one seen. */
const alerts = resource(api.alerts, 60_000);

/** Where a browser kept its own marker before the service did: the newest seen alert's time, in epoch ms. */
const LEGACY_SEEN_KEY = "mirrorwatch.alertsSeen";

/** The newest alert this browser has marked as seen. The service keeps the marker, so every device agrees. */
const marker = session(0);
/** The marker as the service last confirmed it, to fall back to when a move forward fails. */
let confirmed = 0;
let legacyChecked = false;

/** Asks the service to move the marker to `through`. The badge follows at once, and falls back if the service refuses. */
async function moveSeen(through: number) {
    marker.set(Math.max(marker.get(), through));
    try {
        const { seen_through } = await api.markAlertsSeen(through);
        confirmed = Math.max(confirmed, seen_through);
        marker.set(Math.max(marker.get(), confirmed));
    } catch {
        marker.set(confirmed);
    }
}

/**
 * Sends a marker this browser kept in localStorage before the service kept one, once, then deletes
 * it: the newest alert at or before that time counts as seen.
 */
async function migrateLegacySeen(list: Alert[], seen: number) {
    if (legacyChecked) return;
    legacyChecked = true;
    try {
        const saved = localStorage.getItem(LEGACY_SEEN_KEY);
        if (saved === null) return;
        const seenAt = Number(saved) || 0;
        const through = Math.max(0, ...list.filter((alert) => Date.parse(alert.created_at) <= seenAt).map((alert) => alert.id));
        if (through > seen) await moveSeen(through);
        if (through <= Math.max(seen, confirmed)) localStorage.removeItem(LEGACY_SEEN_KEY);
        else legacyChecked = false;
    } catch {
        // Storage is blocked, so nothing was kept in it.
    }
}

export interface AlertsRead extends Read<Alert[]> {
    /** The id of the newest alert seen on any device; 0 when none. */
    seen: number;
}

export function useAlerts(): Omit<AlertsRead, "set"> {
    const { data, set: _, ...read } = alerts.use();
    const moved = marker.use();
    const seen = Math.max(data?.seen_through ?? 0, moved);
    useEffect(() => {
        if (!data) return;
        confirmed = Math.max(confirmed, data.seen_through);
        void migrateLegacySeen(data.alerts, data.seen_through);
    }, [data]);
    return { ...read, data: data?.alerts ?? null, seen };
}

/** Marks every alert of `list` as seen, on every device. */
export function markAlertsSeen(list: Alert[], seen: number) {
    const newest = Math.max(0, ...list.map((alert) => alert.id));
    if (newest > seen) void moveSeen(newest);
}

export function unseenCount(list: Alert[] | null, seen: number) {
    return (list ?? []).filter((alert) => alert.id > seen).length;
}
