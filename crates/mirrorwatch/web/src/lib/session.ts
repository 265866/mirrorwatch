import { useEffect, useSyncExternalStore } from "react";

/** Something that lasts until the tab closes, whichever page is open: work under way, how it ended, a draft. */
export interface Session<T> {
    get: () => T;
    set: (value: T) => void;
    use: () => T;
}

export function session<T>(initial: T): Session<T> {
    let value = initial;
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    };
    const get = () => value;
    return {
        get,
        set(next) {
            value = next;
            for (const listener of listeners) listener();
        },
        use: () => useSyncExternalStore(subscribe, get, () => initial),
    };
}

const turns = new Map<string, Promise<unknown>>();

/** Runs `work` once all that was asked for the same thing before it has ended, so writes to it never cross. */
export function inTurn<T>(thing: string, work: () => Promise<T>): Promise<T> {
    const mine = (turns.get(thing) ?? Promise.resolve()).then(work, work);
    turns.set(thing, mine);
    const done = () => {
        if (turns.get(thing) === mine) turns.delete(thing);
    };
    mine.then(done, done);
    return mine;
}

/** Whether the person is looking at `page`, where an outcome shows in its own place. */
export const isOpen = (page: string) => window.location.pathname === page;

/** Runs `act` once the person has left `page`, and not when React only draws it anew. */
export function useOnLeave(page: string, act: () => void) {
    useEffect(
        () => () =>
            queueMicrotask(() => {
                if (!isOpen(page)) act();
            }),
        [page, act],
    );
}
