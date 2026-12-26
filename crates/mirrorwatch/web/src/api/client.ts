import { BadAnswer, type Shape } from "./shape";
import * as shapes from "./shapes";
import type { Alerts, ItemDetail, Kind, Lookup, Overview, Settings, Storage, StorageSettings, Watchlist, WatchlistEntry } from "./types";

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

/** What to ask for, and what its answer must hold. */
export interface Endpoint<T> {
    path: string;
    shape: Shape<T>;
}

async function request<T>(method: string, { path, shape }: Endpoint<T>, body?: unknown, signal?: AbortSignal): Promise<T> {
    const text = await requestText(method, path, body, signal);
    let answer: unknown;
    try {
        answer = JSON.parse(text);
    } catch (error) {
        throw new BadAnswer(`The service sent an answer this page can't read: ${text ? "it isn't JSON" : "it is empty"}`, { cause: error });
    }
    return shape(answer, "");
}

export function get<T>(endpoint: Endpoint<T>, signal?: AbortSignal): Promise<T> {
    return request("GET", endpoint, undefined, signal);
}

/** Asks for a change that the service only says yes or no to. */
async function send(method: string, path: string, body?: unknown): Promise<void> {
    await requestText(method, path, body);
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

function itemPath(kind: Kind, name: string) {
    return `/api/items/${kind}/${namePath(name)}`;
}

/** The GitHub repository endpoints, which all take the commit or ref to read. The last three are downloads. */
export function repoApi(name: string) {
    const base = itemPath("github", name);
    return {
        refs: (snapshot: string) => ({ path: `${base}/refs?${query({ snapshot })}`, shape: shapes.refs }),
        tree: (oid: string, path: string) => ({ path: `${base}/tree?${query({ oid, path })}`, shape: shapes.tree(path) }),
        blob: (oid: string, path: string) => ({ path: `${base}/blob?${query({ oid, path })}`, shape: shapes.blob(path) }),
        log: (oid: string, skip: number, path?: string | null) => ({ path: `${base}/log?${query(path ? { oid, skip, path } : { oid, skip })}`, shape: shapes.log }),
        commit: (oid: string) => ({ path: `${base}/commit?${query({ oid })}`, shape: shapes.patch }),
        compare: (from: string, to: string) => ({ path: `${base}/compare?${query({ from, to })}`, shape: shapes.compare }),
        resolve: (rev: string) => ({ path: `${base}/resolve?${query({ rev })}`, shape: shapes.resolved }),
        raw: (oid: string, path: string) => `${base}/raw?${query({ oid, path })}`,
        archive: (oid: string) => `${base}/archive?${query({ oid })}`,
        bundle: () => `${base}/bundle`,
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

export function blobUrl(sha256: string, name: string, inline = false) {
    const params: Record<string, string> = { name };
    if (inline) params.inline = "1";
    return `/api/blobs/${encodeURIComponent(sha256)}?${query(params)}`;
}

export const api = {
    overview: { path: "/api/overview", shape: shapes.overview } satisfies Endpoint<Overview>,
    alerts: { path: "/api/alerts", shape: shapes.alerts } satisfies Endpoint<Alerts>,
    watchlist: { path: "/api/watchlist", shape: shapes.watchlist } satisfies Endpoint<Watchlist>,
    storage: { path: "/api/storage", shape: shapes.storage } satisfies Endpoint<Storage>,
    item: (kind: Kind, name: string): Endpoint<ItemDetail> => ({ path: itemPath(kind, name), shape: shapes.itemDetail(kind, name) }),
    /** Where `owner/name` exists, to pick the kind when adding. */
    lookup: (name: string): Endpoint<Lookup> => ({ path: `/api/lookup?${query({ name })}`, shape: shapes.lookup }),
    startPass: () => send("POST", "/api/passes", {}),
    addEntry: (entry: WatchlistEntry) => request("POST", { path: "/api/watchlist", shape: shapes.addedEntry(entry) }, entry),
    editEntry: (kind: Kind, name: string, change: { note: string | null; releases: boolean }) => send("PUT", `/api/watchlist/${kind}/${namePath(name)}`, change),
    removeEntry: (kind: Kind, name: string) => send("DELETE", `/api/watchlist/${kind}/${namePath(name)}`),
    saveSettings: (settings: Settings) => send("PUT", "/api/settings", settings),
    saveStorage: (settings: StorageSettings) => send("PUT", "/api/storage", settings),
    /** Asks for a check. The answer names the request, and the item says how the check for it ended. */
    checkItem: (kind: Kind, name: string) => request("POST", { path: `${itemPath(kind, name)}/check`, shape: shapes.checkRequest }, {}),
    markAlertsSeen: (through: number) => request("PUT", { path: "/api/alerts/seen", shape: shapes.alertsSeen }, { through }),
};

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
