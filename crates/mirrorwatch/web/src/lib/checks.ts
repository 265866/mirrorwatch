import { api, ApiError, errorText, get } from "../api/client";
import type { ItemDetail, ItemSummary, RequestedCheck } from "../api/types";
import { changed } from "./data";
import { overview } from "./overview";
import { session } from "./session";
import { itemHref, itemStatus } from "./status";
import { toastItem } from "./toast";

/** The items that are being checked because someone asked, by key. */
const running = session<ReadonlySet<string>>(new Set());

export function useIsChecking(key: string) {
    return running.use().has(key);
}

function mark(key: string, isRunning: boolean) {
    const next = new Set(running.get());
    if (isRunning) next.add(key);
    else next.delete(key);
    running.set(next);
}

const POLL_MS = 1000;
const LONGEST_MS = 5 * 60_000;
/** Failed reads in a row before the check is given up. */
const MOST_FAILURES = 10;

/** Reads the item every second until it says how the check for `request` ended. Null when that takes too long. */
async function outcome({ kind, name }: ItemSummary, request: number): Promise<{ item: ItemDetail; check: RequestedCheck } | null> {
    let failures = 0;
    for (const deadline = Date.now() + LONGEST_MS; Date.now() < deadline; ) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        try {
            const item = await get(api.item(kind, name));
            failures = 0;
            const check = item.requested_checks.find((one) => one.request >= request);
            if (check) return { item, check };
        } catch (error) {
            failures += 1;
            const isRefused = error instanceof ApiError && error.status >= 400 && error.status < 500;
            if (isRefused || failures === MOST_FAILURES) throw error;
        }
    }
    return null;
}

function verdict({ availability, consecutive_failures, recovered, copied }: RequestedCheck, label: string) {
    if (availability !== "available" || consecutive_failures > 0) return label;
    return recovered ? `Back up${copied ? " · copied" : ""}` : `Up · ${copied ? "copied" : "no change"}`;
}

/** Checks one item now, and says in a toast what came of it. A second press while it runs does nothing. */
export async function checkNow(item: ItemSummary) {
    const { key, kind, name } = item;
    if (running.get().has(key)) return;
    mark(key, true);
    // A toast doesn't link to where you already are.
    const say = (message: string, tone: Parameters<typeof toastItem>[2]) =>
        toastItem(window.location.pathname.startsWith(itemHref(kind, name)) ? { label: name } : { label: name, href: itemHref(kind, name) }, message, tone, `${kind}:${name}`);
    try {
        const { request } = await api.checkItem(kind, name);
        const ended = await outcome(item, request);
        if (ended) {
            const { label, tone } = itemStatus({ ...ended.item, ...ended.check });
            say(verdict(ended.check, label), tone);
        } else say("No outcome yet", "neutral");
    } catch (error) {
        say(`Couldn't be checked: ${errorText(error)}`, "danger");
    } finally {
        mark(key, false);
        changed(api.item(kind, name));
        overview.changed();
    }
}
