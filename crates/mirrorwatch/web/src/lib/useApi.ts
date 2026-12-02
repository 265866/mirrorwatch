import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { get } from "../api/client";

export interface Read<T> {
    data: T | null;
    error: string | null;
    loading: boolean;
    updatedAt: number | null;
    reload: () => void;
}

/**
 * Reads `path` and keeps the last good answer when a later read fails. A null path reads nothing.
 * With `pollMs`, it reads again on that interval while the tab is visible.
 */
export function useApi<T>(path: string | null, pollMs?: number): Read<T> {
    const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null; updatedAt: number | null }>({
        path,
        data: null,
        error: null,
        updatedAt: null,
    });
    const [loading, setLoading] = useState(path !== null);
    const [tick, setTick] = useState(0);
    const reload = useCallback(() => setTick((value) => value + 1), []);

    useEffect(() => {
        if (path === null) {
            setState({ path, data: null, error: null, updatedAt: null });
            setLoading(false);
            return;
        }
        const controller = new AbortController();
        setLoading(true);
        get<T>(path, controller.signal).then(
            (data) => {
                setState({ path, data, error: null, updatedAt: Date.now() });
                setLoading(false);
            },
            (error: unknown) => {
                if (controller.signal.aborted) return;
                const message = error instanceof Error ? error.message : String(error);
                setState((previous) =>
                    previous.path === path
                        ? { ...previous, error: message }
                        : { path, data: null, error: message, updatedAt: null },
                );
                setLoading(false);
            },
        );
        return () => controller.abort();
    }, [path, tick]);

    useEffect(() => {
        if (!pollMs || path === null) return;
        const timer = window.setInterval(() => {
            if (document.visibilityState === "visible") reload();
        }, pollMs);
        return () => window.clearInterval(timer);
    }, [pollMs, path, reload]);

    const current = state.path === path;
    return {
        data: current ? state.data : null,
        error: current ? state.error : null,
        loading: loading || !current,
        updatedAt: current ? state.updatedAt : null,
        reload,
    };
}

/** Runs a mutation and reports whether it is running and how it failed. */
export function useAction() {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const run = useCallback(async (action: () => Promise<unknown>) => {
        setBusy(true);
        setError(null);
        try {
            await action();
            return true;
        } catch (caught) {
            if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught));
            return false;
        } finally {
            if (mounted.current) setBusy(false);
        }
    }, []);
    return { busy, error, run, clearError: () => setError(null) };
}

const clockListeners = new Set<() => void>();
let now = Date.now();
window.setInterval(() => {
    now = Date.now();
    for (const listener of clockListeners) listener();
}, 1000);

/** The current time, updated every second, for relative times that tick. */
export function useNow() {
    return useSyncExternalStore(
        (listener) => {
            clockListeners.add(listener);
            return () => clockListeners.delete(listener);
        },
        () => now,
    );
}
