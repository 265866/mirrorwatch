import { createPollCache, usePoll } from "pergola";
import { useCallback, useLayoutEffect } from "react";
import { ApiError, type Endpoint, errorText, get } from "../api/client";

export interface Read<T> {
    data: T | null;
    error: string | null;
    /** The HTTP status of the failed read, such as 404, or 0 when the service couldn't be reached. */
    errorStatus: number | null;
    loading: boolean;
    updatedAt: number | null;
    /** Changes with each good read, also when it brings nothing new. */
    readAt: number | null;
    reload: () => Promise<void>;
    /** Takes what a write has changed. A read that began before it no longer counts. */
    set: (data: T) => void;
}

/** What a Retry button does for this read, or nothing when trying again can't help, as after a 404. */
export function retryOf({ errorStatus, reload }: Pick<Read<unknown>, "errorStatus" | "reload">) {
    return errorStatus === null || errorStatus === 0 || errorStatus >= 500 ? () => void reload() : undefined;
}

/** Every answer read so far, by its path. */
export const cache = createPollCache();

/** Git can take long to compare two commits of a large repository. */
const TIMEOUT_MS = 120_000;

/** An answer with the path it is from, because a poll shows its last data until another path has some. */
interface Answer<T> {
    path: string;
    /** Tells two answers apart that say the same. */
    at: number;
    data: T;
}

function reader<T>(endpoint: Endpoint<T>) {
    return async ({ signal }: { signal: AbortSignal }): Promise<Answer<T>> => ({ path: endpoint.path, data: await get(endpoint, signal), at: performance.now() });
}

/**
 * Reads an answer, which every part that asks for it shares. The last good one stays when a later read
 * fails. Null reads nothing. With `every`, it reads again that long after each read, while the tab shows.
 */
export function useRead<T>(endpoint: Endpoint<T> | null, every: number | null = null): Read<T> {
    const poll = usePoll<Answer<T>>({ key: endpoint?.path ?? "", read: endpoint && reader(endpoint), every, cache, timeout: TIMEOUT_MS });
    const path = endpoint?.path;
    const answer = path !== undefined && poll.data?.path === path ? poll.data : null;
    const { set: keep } = poll;
    const set = useCallback((data: T) => (path === undefined ? undefined : keep({ path, data, at: performance.now() })), [path, keep]);
    return {
        data: answer?.data ?? null,
        error: poll.error && errorText(poll.error),
        errorStatus: poll.error instanceof ApiError ? poll.error.status : null,
        loading: path !== undefined && (poll.loading || poll.refreshing),
        updatedAt: answer && poll.updatedAt,
        readAt: answer && answer.at,
        reload: poll.reload,
        set,
    };
}

/** Starts a read now, for a part that will ask for it soon. */
export function prefetch<T>(endpoint: Endpoint<T>) {
    cache.prefetch(endpoint.path, reader(endpoint));
}

/** Something on the service changed this answer. It is read again where it shows, and before it shows anywhere else. */
export function changed({ path }: Endpoint<unknown>) {
    void cache.invalidate(path);
}

/** An answer that writes change too, from any page. */
export interface Resource<T> {
    use: () => Read<T>;
    /** The last answer that was on screen, with every change the service has confirmed since. */
    get: () => T | null;
    /**
     * What the service holds at this moment, past every cache. A write that replaces more than the one
     * thing that changed is composed from this, in its turn, so it never sends back something that an
     * earlier write, one whose answer was lost, or another device has changed.
     */
    fresh: () => Promise<T>;
    /** Puts a change the service has confirmed on screen at once, then reads what the service made of it. */
    confirm: (change: (data: T) => T) => void;
    changed: () => void;
    reload: () => Promise<void>;
}

export function resource<T>(endpoint: Endpoint<T>, every: number | null = null): Resource<T> {
    let last: T | null = null;
    const shown = new Set<Pick<Read<T>, "set" | "reload">>();
    const first = () => [...shown][0];
    return {
        use() {
            const read = useRead(endpoint, every);
            const { data, set, reload } = read;
            useLayoutEffect(() => {
                if (data !== null) last = data;
            }, [data]);
            useLayoutEffect(() => {
                const screen = { set, reload };
                shown.add(screen);
                return () => {
                    shown.delete(screen);
                };
            }, [set, reload]);
            return read;
        },
        get: () => last,
        fresh: () => get(endpoint),
        confirm(change) {
            if (last !== null) last = change(last);
            const screen = first();
            // Without a screen nothing shows it, and the next one that does reads it first.
            if (last === null || !screen) {
                changed(endpoint);
                return;
            }
            screen.set(last);
            void screen.reload();
        },
        changed: () => changed(endpoint),
        reload: async () => {
            await first()?.reload().catch(() => undefined);
            // React draws the answer in a moment, and only then is it the last one.
            await new Promise((resolve) => setTimeout(resolve));
        },
    };
}
