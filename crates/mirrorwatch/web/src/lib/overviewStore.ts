import { formatCount, toast } from "pergola";
import { createElement, useEffect, useSyncExternalStore } from "react";
import { api, get } from "../api/client";
import type { Overview } from "../api/types";
import { Link } from "./router";
import { itemHref } from "./status";

/**
 * One poll of `GET /api/overview` that the shell's nav badge and the Overview page share, plus the
 * pass that Run pass started, which outlives the page that started it.
 */
interface State {
    data: Overview | null;
    error: string | null;
    loading: boolean;
    updatedAt: number | null;
    /** Set from the click on Run pass until that pass finishes. */
    passRequested: boolean;
}

const POLL_MS = 30_000;
const PASS_POLL_MS = 1000;
let state: State = { data: null, error: null, loading: false, updatedAt: null, passRequested: false };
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

/** Starts a pass, then reads the overview every second until a pass newer than the click finishes. */
export async function runPassNow() {
    if (state.passRequested) return;
    const before = state.data?.last_pass ?? null;
    set({ passRequested: true });
    try {
        const started = await api.startPass();
        // The answer names the pass it started; without one, any pass newer than the last will do.
        const isOurs = (id: number) => (started ? id >= started.id : before === null || id > before.id);
        const deadline = Date.now() + 30 * 60_000;
        while (Date.now() < deadline) {
            await new Promise((resolve) => window.setTimeout(resolve, PASS_POLL_MS));
            await refreshOverview();
            const pass = state.data?.last_pass;
            if (pass && isOurs(pass.id) && pass.finished_at) {
                const failures = pass.failures ?? 0;
                const failing = failures > 0 ? state.data?.items.find((item) => item.watched && item.consecutive_failures > 0) : undefined;
                const checked = `Pass done · ${pass.items ?? 0} checked`;
                if (failing && failures === 1) {
                    const link = createElement(Link, { key: "item", className: "link", href: itemHref(failing.kind, failing.name) }, failing.name);
                    toast({ tone: "warning", title: [`${checked} · failed: `, link], about: `${failing.kind}:${failing.name}` });
                } else {
                    toast({ tone: failures > 0 ? "warning" : "ok", title: failures > 0 ? `${checked} · ${formatCount(failures, "failure")}` : `${checked} · no failures` });
                }
                return;
            }
        }
    } catch (error) {
        toast({ tone: "danger", title: "Couldn't start a pass", detail: error instanceof Error ? error.message : String(error) });
    } finally {
        set({ passRequested: false });
    }
}

let started = false;
function start() {
    if (started) return;
    started = true;
    void refreshOverview();
    window.setInterval(() => {
        if (document.visibilityState === "visible" && !state.passRequested) void refreshOverview();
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
        () => state,
    );
}
