import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

const listeners = new Set<() => void>();

function notify() {
    for (const listener of listeners) listener();
}

window.addEventListener("popstate", notify);

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function snapshot() {
    return window.location.pathname + window.location.search;
}

export function navigate(to: string, options: { replace?: boolean } = {}) {
    if (to === snapshot()) return;
    const samePath = new URL(to, window.location.origin).pathname === window.location.pathname;
    if (options.replace) window.history.replaceState(null, "", to);
    else window.history.pushState(null, "", to);
    if (!samePath) document.querySelector(".content")?.scrollTo(0, 0);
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

export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
    const handle = (event: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(event);
        if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey ||
            rest.target
        ) {
            return;
        }
        event.preventDefault();
        navigate(href);
    };
    return <a href={href} onClick={handle} {...rest} />;
}
