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

function currentKey(): string {
    const state: unknown = window.history.state;
    if (typeof state === "object" && state !== null && "key" in state && typeof state.key === "string") return state.key;
    const key = newKey();
    window.history.replaceState({ key }, "");
    return key;
}

let scrollFrame = 0;
window.addEventListener(
    "scroll",
    () => {
        if (scrollFrame) return;
        scrollFrame = window.requestAnimationFrame(() => {
            scrollFrame = 0;
            positions.set(currentKey(), window.scrollY);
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

window.addEventListener("popstate", () => {
    const page = window.location.pathname + window.location.search;
    const fragmentOnly = page === lastPage;
    lastPage = page;
    if (fragmentOnly) return;
    notify();
    restoreScroll(positions.get(currentKey()) ?? 0);
});

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function snapshot() {
    return window.location.pathname + window.location.search;
}

/**
 * Goes to `to`. A new page starts at the top; a change of query on the same page keeps the
 * scroll, unless `scroll` says otherwise.
 */
export function navigate(to: string, options: { replace?: boolean; scroll?: "top" | "keep" } = {}) {
    if (to === snapshot()) return;
    const samePath = new URL(to, window.location.origin).pathname === window.location.pathname;
    positions.set(currentKey(), window.scrollY);
    if (options.replace) window.history.replaceState({ key: currentKey() }, "", to);
    else window.history.pushState({ key: newKey() }, "", to);
    lastPage = window.location.pathname + window.location.search;
    stopRestoring();
    if ((options.scroll ?? (samePath ? "keep" : "top")) === "top") window.scrollTo(0, 0);
    notify();
}

export interface Location {
    pathname: string;
    params: URLSearchParams;
}

export function useLocation(): Location {
    const href = useSyncExternalStore(subscribe, snapshot);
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
