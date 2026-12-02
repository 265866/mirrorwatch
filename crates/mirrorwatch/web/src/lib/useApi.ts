import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError, get } from "../api/client";

export interface Read<T> {
    data: T | null;
    error: string | null;
    /** The HTTP status of the failed read, such as 404, or 0 when the service couldn't be reached. */
    errorStatus: number | null;
    loading: boolean;
    updatedAt: number | null;
    reload: () => void;
}

interface State<T> {
    path: string | null;
    data: T | null;
    error: string | null;
    errorStatus: number | null;
    updatedAt: number | null;
}

/** Retrying can only help a failure that isn't the service saying no, such as a 404. */
export function retryable(status: number | null) {
    return status === null || status === 0 || status >= 500;
}

// The last good answer per path, so going Back shows the page at once (and at its old height,
// which scroll restoring needs) while it reads again.
const CACHE_LIMIT = 200;
const cache = new Map<string, unknown>();

function remember(path: string, data: unknown) {
    cache.delete(path);
    cache.set(path, data);
    if (cache.size > CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
}

/**
 * Reads `path` and keeps the last good answer when a later read fails. A null path reads nothing.
 * With `pollMs`, it reads again on that interval while the tab is visible.
 */
export function useApi<T>(path: string | null, pollMs?: number): Read<T> {
    const [state, setState] = useState<State<T>>({ path, data: null, error: null, errorStatus: null, updatedAt: null });
    const [loading, setLoading] = useState(path !== null);
    const [tick, setTick] = useState(0);
    const reload = useCallback(() => setTick((value) => value + 1), []);

    useEffect(() => {
        if (path === null) {
            setState({ path, data: null, error: null, errorStatus: null, updatedAt: null });
            setLoading(false);
            return;
        }
        const controller = new AbortController();
        setLoading(true);
        get<T>(path, controller.signal).then(
            (data) => {
                remember(path, data);
                setState({ path, data, error: null, errorStatus: null, updatedAt: Date.now() });
                setLoading(false);
            },
            (error: unknown) => {
                if (controller.signal.aborted) return;
                const message = error instanceof Error ? error.message : String(error);
                const errorStatus = error instanceof ApiError ? error.status : null;
                setState((previous) =>
                    previous.path === path
                        ? { ...previous, error: message, errorStatus }
                        : { path, data: null, error: message, errorStatus, updatedAt: null },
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
    const cached = path !== null ? ((cache.get(path) as T | undefined) ?? null) : null;
    return {
        data: (current ? state.data : null) ?? cached,
        error: current ? state.error : null,
        errorStatus: current ? state.errorStatus : null,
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
    const running = useRef(false);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const run = useCallback(async (action: () => Promise<unknown>) => {
        // A second click before the first answer must not send the request twice.
        if (running.current) return false;
        running.current = true;
        setBusy(true);
        setError(null);
        try {
            await action();
            return true;
        } catch (caught) {
            if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught));
            return false;
        } finally {
            running.current = false;
            if (mounted.current) setBusy(false);
        }
    }, []);
    const clearError = useCallback(() => setError(null), []);
    return { busy, error, run, clearError };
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
