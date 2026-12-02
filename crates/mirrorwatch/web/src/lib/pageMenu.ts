import { useEffect, useRef, useSyncExternalStore } from "react";
import type { MenuItem } from "../components/ui";

/**
 * Actions the open view adds to the phone's ⋯ menu, such as History and .tar.gz for the code on
 * screen, which a wide screen shows in the view itself.
 */
let items: MenuItem[] = [];
const listeners = new Set<() => void>();

function set(next: MenuItem[]) {
    items = next;
    for (const listener of listeners) listener();
}

/** Puts `next` in the ⋯ menu while the calling view is mounted. `key` says when they changed. */
export function usePageMenu(next: MenuItem[], key: string) {
    const latest = useRef(next);
    latest.current = next;
    useEffect(() => {
        set(latest.current);
        return () => set([]);
    }, [key]);
}

export function usePageMenuItems() {
    return useSyncExternalStore(
        (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        () => items,
    );
}
