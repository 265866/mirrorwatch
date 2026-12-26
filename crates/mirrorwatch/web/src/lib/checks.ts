import { api, ApiError, errorText, get } from "../api/client";
import type { ItemDetail, ItemSummary } from "../api/types";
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

/** Reads the item every second until its check time moves, which the service writes with the outcome. Null when that takes too long. */
async function outcome(before: ItemDetail): Promise<ItemDetail | null> {
    let failures = 0;
    for (const deadline = Date.now() + LONGEST_MS; Date.now() < deadline; ) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        try {
            const after = await get(api.item(before.kind, before.name));
            failures = 0;
            if (after.key === before.key && after.last_checked_at !== before.last_checked_at) return after;
        } catch (error) {
            failures += 1;
            const isRefused = error instanceof ApiError && error.status >= 400 && error.status < 500;
            if (isRefused || failures === MOST_FAILURES) throw error;
        }
    }
    return null;
}

function verdict(before: ItemDetail, after: ItemDetail) {
    if (after.availability !== "available" || after.consecutive_failures > 0) return itemStatus(after).label;
    const copied = after.versions !== before.versions || after.files !== before.files;
    const wasDown = before.consecutive_failures > 0 || before.availability !== "available";
    return wasDown ? `Back up${copied ? " · copied" : ""}` : `Up${copied ? " · copied" : " · no change"}`;
}

/** Checks one item now, and says in a toast what came of it. A second press while it runs does nothing. */
export async function checkNow({ key, kind, name }: ItemSummary) {
    if (running.get().has(key)) return;
    mark(key, true);
    // A toast doesn't link to where you already are.
    const say = (message: string, tone: Parameters<typeof toastItem>[2]) =>
        toastItem(window.location.pathname.startsWith(itemHref(kind, name)) ? { label: name } : { label: name, href: itemHref(kind, name) }, message, tone, `${kind}:${name}`);
    try {
        const before = await get(api.item(kind, name));
        await api.checkItem(kind, name);
        const after = await outcome(before);
        if (after) say(verdict(before, after), itemStatus(after).tone);
        else say("Check still running", "neutral");
    } catch (error) {
        say(`Couldn't be checked: ${errorText(error)}`, "danger");
    } finally {
        mark(key, false);
        changed(api.item(kind, name));
        overview.changed();
    }
}
