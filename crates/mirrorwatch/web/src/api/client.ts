import type { Kind, Pass, Settings, StorageSettings, WatchlistEntry } from "./types";

export class ApiError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

async function errorMessage(response: Response): Promise<string> {
    const text = await response.text();
    try {
        const body: unknown = JSON.parse(text);
        if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
            return body.error;
        }
    } catch {
        // Not JSON, such as a proxy's error page; fall back to the status line.
    }
    return `${response.status} ${response.statusText}`.trim();
}

/** The body of a successful answer, or an `ApiError` with the service's message. */
async function requestText(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<string> {
    const mutating = method !== "GET";
    let response: Response;
    try {
        response = await fetch(path, {
            method,
            signal,
            headers: mutating ? { "Content-Type": "application/json", "X-Mirrorwatch": "1" } : undefined,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        throw new ApiError(0, "Can't reach the service");
    }
    if (!response.ok) throw new ApiError(response.status, await errorMessage(response));
    return response.text();
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const text = await requestText(method, path, body, signal);
    return (text ? JSON.parse(text) : null) as T;
}

export function get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return request<T>("GET", path, undefined, signal);
}

/** Reads a file as text, such as a stored blob. */
export function getText(path: string, signal?: AbortSignal): Promise<string> {
    return requestText("GET", path, undefined, signal);
}

function query(params: Record<string, string | number>) {
    return new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])).toString();
}

/** `owner/name` as two encoded path segments. */
function namePath(name: string) {
    return name.split("/").map(encodeURIComponent).join("/");
}

export function itemPath(kind: Kind, name: string) {
    return `/api/items/${kind}/${namePath(name)}`;
}

/** The GitHub repository endpoints, which all take the commit or ref to read. */
export function repoApi(name: string) {
    const base = itemPath("github", name);
    return {
        refs: (snapshot?: string) => (snapshot ? `${base}/refs?${query({ snapshot })}` : `${base}/refs`),
        tree: (oid: string, path: string) => `${base}/tree?${query({ oid, path })}`,
        blob: (oid: string, path: string) => `${base}/blob?${query({ oid, path })}`,
        raw: (oid: string, path: string) => `${base}/raw?${query({ oid, path })}`,
        archive: (oid: string) => `${base}/archive?${query({ oid })}`,
        bundle: () => `${base}/bundle`,
        log: (oid: string, skip: number, path?: string | null) =>
            `${base}/log?${query(path ? { oid, skip, path } : { oid, skip })}`,
        commit: (oid: string) => `${base}/commit?${query({ oid })}`,
        compare: (from: string, to: string) => `${base}/compare?${query({ from, to })}`,
        resolve: (rev: string) => `${base}/resolve?${query({ rev })}`,
    };
}

/** A .tar of a release's kept files. */
export function releaseArchiveUrl(name: string, release: number) {
    return `${itemPath("github", name)}/releases/${release}/archive`;
}

/** A .tar of a model revision's kept files, at their paths. */
export function revisionArchiveUrl(name: string, revision: string) {
    return `${itemPath("huggingface", name)}/revisions/${encodeURIComponent(revision)}/archive`;
}

/** Where `owner/name` exists, to pick the kind when adding. */
export function lookupUrl(name: string) {
    return `/api/lookup?${query({ name })}`;
}

export function blobUrl(sha256: string, name: string, inline = false) {
    const params: Record<string, string> = { name };
    if (inline) params.inline = "1";
    return `/api/blobs/${encodeURIComponent(sha256)}?${query(params)}`;
}

export const api = {
    watchlist: "/api/watchlist",
    startPass: () => request<Pass | null>("POST", "/api/passes", {}),
    addEntry: (entry: WatchlistEntry) => request<unknown>("POST", "/api/watchlist", entry),
    editEntry: (kind: Kind, name: string, change: { note: string | null; releases: boolean }) =>
        request<unknown>("PUT", `/api/watchlist/${kind}/${namePath(name)}`, change),
    removeEntry: (kind: Kind, name: string) => request<unknown>("DELETE", `/api/watchlist/${kind}/${namePath(name)}`),
    saveSettings: (settings: Settings) => request<unknown>("PUT", "/api/settings", settings),
    storage: "/api/storage",
    saveStorage: (settings: StorageSettings) => request<unknown>("PUT", "/api/storage", settings),
    checkItem: (kind: Kind, name: string) => request<unknown>("POST", `/api/items/${kind}/${namePath(name)}/check`, {}),
    markAlertsSeen: (through: number) => request<{ seen_through: number }>("PUT", "/api/alerts/seen", { through }),
};

