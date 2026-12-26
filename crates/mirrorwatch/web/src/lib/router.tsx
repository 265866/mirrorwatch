import { confirmLeave, hasUnsaved } from "pergola";
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

const listeners = new Set<() => void>();

function notify() {
    for (const listener of listeners) listener();
}

// The window scrolls, and pages fill in after their reads finish, so the browser's own restore on
// Back runs too early. Each history entry gets a key; its scroll position is kept under that key
// and restored once the page is tall enough.
window.history.scrollRestoration = "manual";
const positions = new Map<string, number>();

function newKey() {
    return Math.random().toString(36).slice(2, 10);
}

/** What each history entry holds: a key for its scroll position, and its place in the history. */
interface Entry {
    key: string;
    index: number;
}

/** The place in the history of the page on screen, and its whole address. */
let position = 0;
let lastHref = window.location.href;

function currentEntry(): Entry {
    const state: unknown = window.history.state;
    if (typeof state === "object" && state !== null && "key" in state && typeof state.key === "string") {
        return { key: state.key, index: "index" in state && typeof state.index === "number" ? state.index : position };
    }
    // The browser made it for a `#fragment` link: right after the last one, or in its place when the address is the same.
    const entry = { key: newKey(), index: window.location.href === lastHref ? position : position + 1 };
    window.history.replaceState(entry, "");
    return entry;
}

/** Names the history entry on screen, which no other one shares. */
export function historyKey() {
    return currentEntry().key;
}

position = currentEntry().index;

function arrived() {
    position = currentEntry().index;
    lastHref = window.location.href;
}

let scrollFrame = 0;
window.addEventListener(
    "scroll",
    () => {
        if (scrollFrame) return;
        scrollFrame = window.requestAnimationFrame(() => {
            scrollFrame = 0;
            positions.set(currentEntry().key, window.scrollY);
        });
    },
    { passive: true },
);

let restoreTimer = 0;
function stopRestoring() {
    window.clearInterval(restoreTimer);
    for (const type of ["wheel", "touchstart", "keydown", "pointerdown"]) window.removeEventListener(type, stopRestoring);
}

/** Scrolls back to `target` as the page fills in, for up to 2 s or until the user scrolls. */
function restoreScroll(target: number) {
    stopRestoring();
    const deadline = Date.now() + 2000;
    const attempt = () => {
        if (Math.abs(window.scrollY - target) > 1) window.scrollTo(0, target);
        if (Date.now() > deadline) stopRestoring();
    };
    for (const type of ["wheel", "touchstart", "keydown", "pointerdown"]) window.addEventListener(type, stopRestoring, { passive: true });
    restoreTimer = window.setInterval(attempt, 50);
    attempt();
}

// A click on a `#fragment` link also fires popstate. Only a change of path or query is a new page;
// a fragment alone is left to the browser's own scroll to that anchor.
let lastPage = window.location.pathname + window.location.search;
const pathOf = (page: string) => new URL(page, window.location.origin).pathname;

/** What to do about the next popstate: "back" only put the address back, and "go" was already allowed. */
let expected: "back" | "go" | null = null;

window.addEventListener("popstate", () => {
    const why = expected;
    expected = null;
    if (why === "back") {
        arrived();
        return;
    }
    const page = window.location.pathname + window.location.search;
    const { key, index } = currentEntry();
    const by = index - position;
    // The browser has already moved, so the address goes back while the question is open.
    if (why !== "go" && hasUnsaved() && window.location.pathname !== pathOf(lastPage)) {
        if (by === 0) {
            // Something else made this entry, so how far to go back isn't known. The page gets a new entry instead.
            window.history.pushState({ key: newKey(), index: position + 1 } satisfies Entry, "", lastPage);
            arrived();
            void confirmLeave().then((leave) => {
                if (leave) move(page, {});
            });
            return;
        }
        expected = "back";
        window.history.go(-by);
        void confirmLeave().then((leave) => {
            if (!leave) return;
            expected = "go";
            window.history.go(by);
        });
        return;
    }
    const fragmentOnly = page === lastPage;
    lastPage = page;
    arrived();
    if (fragmentOnly) return;
    notify();
    restoreScroll(positions.get(key) ?? 0);
});

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function snapshot() {
    return window.location.pathname + window.location.search;
}

/** Names a place on the page in the address, without a history entry of its own. */
export function replaceHash(hash: string) {
    window.history.replaceState(window.history.state, "", snapshot() + hash);
    arrived();
}

/**
 * Goes to `to`. A new page starts at the top; a change of query on the same page keeps the
 * scroll, unless `scroll` says otherwise. Asks first when that would lose something unsaved.
 */
export function navigate(to: string, options: { replace?: boolean; scroll?: "top" | "keep" } = {}) {
    if (to === snapshot()) return;
    if (pathOf(to) === window.location.pathname || !hasUnsaved()) {
        move(to, options);
        return;
    }
    void confirmLeave().then((leave) => {
        if (leave) move(to, options);
    });
}

function move(to: string, { replace, scroll }: { replace?: boolean; scroll?: "top" | "keep" }) {
    const samePath = pathOf(to) === window.location.pathname;
    const entry = currentEntry();
    positions.set(entry.key, window.scrollY);
    if (replace) window.history.replaceState(entry, "", to);
    else window.history.pushState({ key: newKey(), index: entry.index + 1 } satisfies Entry, "", to);
    arrived();
    lastPage = window.location.pathname + window.location.search;
    stopRestoring();
    if ((scroll ?? (samePath ? "keep" : "top")) === "top") window.scrollTo(0, 0);
    notify();
}

export interface Location {
    pathname: string;
    params: URLSearchParams;
}

export function useLocation(): Location {
    const href = useSyncExternalStore(subscribe, snapshot, () => "/");
    const url = new URL(href, window.location.origin);
    return { pathname: url.pathname, params: url.searchParams };
}

/** Builds `path?query`, leaving out empty values. */
export function withQuery(path: string, query: Record<string, string | number | null | undefined>) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        if (value !== null && value !== undefined && value !== "") params.set(key, String(value));
    }
    const text = params.toString();
    return text ? `${path}?${text}` : path;
}

/** The current URL with some query values changed; null or "" removes one. */
export function hrefWithParams(patch: Record<string, string | number | null>) {
    const url = new URL(window.location.href);
    for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === "") url.searchParams.delete(key);
        else url.searchParams.set(key, String(value));
    }
    return url.pathname + url.search;
}

export function Link({
    href,
    onClick,
    scroll,
    ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; scroll?: "top" | "keep" }) {
    const handle = (event: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(event);
        if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey ||
            rest.target ||
            rest.download !== undefined
        ) {
            return;
        }
        event.preventDefault();
        navigate(href, { scroll });
    };
    return <a href={href} onClick={handle} {...rest} />;
}
