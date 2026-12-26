import { useLayoutEffect } from "react";
import { api, errorText } from "../api/client";
import type { WatchlistEntry } from "../api/types";
import { changed, resource } from "./data";
import { overview } from "./overview";
import { inTurn, isOpen, session } from "./session";
import { itemHref } from "./status";
import { toastItem } from "./toast";

/** `GET /api/watchlist`: the watched items, and the numbers on the Settings page. */
export const watchlist = resource(api.watchlist);

export interface NoteDraft {
    text: string;
    /** The note the service last said it holds, or nothing after a save that failed, which may have reached it. */
    was?: string | null;
    /** The text on its way to the service, the newest of several. */
    sent: { text: string } | null;
    error: string | null;
}

/** What is under way with one item's watch, or was left undone. */
export interface Work {
    moving?: "adding" | "removing";
    /** Why the last try to watch it failed. */
    failed?: string;
    /** The entry a finished removal took, which Undo puts back. */
    removed?: WatchlistEntry;
    /** The releases setting on its way to the service. */
    releases?: boolean;
    /** The releases setting was saved a moment ago. */
    saved?: boolean;
    /** The open editor of its note. */
    note?: NoteDraft;
}

const work = session<ReadonlyMap<string, Work>>(new Map());
export const useWork = work.use;

const SAVED_MS = 1800;
const nameless: Work = {};

type Item = Pick<WatchlistEntry, "kind" | "name">;

export function entryKey(entry: Item) {
    return `${entry.kind}:${entry.name.toLowerCase()}`;
}

const at = (key: string) => work.get().get(key) ?? nameless;

function update(key: string, change: Work) {
    const next = Object.fromEntries(Object.entries({ ...at(key), ...change }).filter(([, value]) => value !== undefined)) as Work;
    const all = new Map(work.get());
    if (Object.keys(next).length > 0) all.set(key, next);
    else all.delete(key);
    work.set(all);
}

/** The entry as the service holds it now, or nothing when it isn't watched. */
const held = async (entry: WatchlistEntry) => (await watchlist.fresh()).entries.find((one) => entryKey(one) === entryKey(entry));

/** Writes what `change` makes of the entry as the service holds it now. */
async function rewrite(entry: WatchlistEntry, change: Partial<WatchlistEntry>) {
    const now = await held(entry);
    if (!now) throw new Error("It isn't watched any more");
    const next = { ...now, ...change };
    await api.editEntry(entry.kind, entry.name, { note: next.note, releases: next.releases });
    return next;
}

/** Shows the entry as a write has left it, or gone, and reads what else that changed. */
function confirm(entry: WatchlistEntry, next: WatchlistEntry | null) {
    const key = entryKey(entry);
    watchlist.confirm((list) => {
        const others = list.entries.filter((one) => entryKey(one) !== key);
        return { ...list, entries: next ? [...others, next] : others };
    });
    overview.changed();
    changed(api.item(entry.kind, entry.name));
}

/** A failed write may still have reached the service, so the list is read again. */
function report(entry: Item, what: string, error: unknown) {
    toastItem({ label: entry.name, href: itemHref(entry.kind, entry.name) }, `${what}: ${errorText(error)}`, "danger");
    watchlist.changed();
}

/**
 * Puts an item on the watchlist, or back on it, as `compose` says in its turn. Says whether it is there
 * now. A second press while it runs does nothing. A failure is said in a toast unless `isShown`, when it
 * comes, says that it shows in its own place.
 */
export async function watch(item: Item, compose: () => WatchlistEntry | Promise<WatchlistEntry>, isShown = () => false): Promise<boolean> {
    const key = entryKey(item);
    if (at(key).moving) return false;
    update(key, { moving: "adding", failed: undefined });
    return inTurn(key, async () => {
        try {
            const added = await api.addEntry(await compose());
            update(key, { moving: undefined, removed: undefined });
            confirm(added, added);
            return true;
        } catch (error) {
            update(key, { moving: undefined, failed: errorText(error) });
            if (isShown()) watchlist.changed();
            else report(item, "Couldn't watch it", error);
            return false;
        }
    });
}

export function forgetFailure(key: string) {
    if (at(key).failed) update(key, { failed: undefined });
}

/** Takes an item off the watchlist. What it takes is kept for Undo, as the service had it at that moment. */
export function stopWatching(entry: WatchlistEntry) {
    const key = entryKey(entry);
    if (at(key).moving) return;
    update(key, { moving: "removing" });
    void inTurn(key, async () => {
        let removed: WatchlistEntry | undefined;
        try {
            removed = await held(entry);
            await api.removeEntry(entry.kind, entry.name);
        } catch (error) {
            // It may be gone all the same, when only the answer was lost.
            const isGone = removed !== undefined && (await held(entry).then((now) => now === undefined, () => false));
            if (!isGone) {
                update(key, { moving: undefined });
                report(entry, "Couldn't stop watching", error);
                return;
            }
        }
        update(key, { moving: undefined, removed });
        confirm(entry, null);
    });
}

export function keepReleases(entry: WatchlistEntry, releases: boolean) {
    const key = entryKey(entry);
    if (at(key).moving || at(key).releases !== undefined) return;
    update(key, { releases, saved: undefined });
    void inTurn(key, async () => {
        try {
            const next = await rewrite(entry, { releases });
            update(key, { releases: undefined, saved: true });
            confirm(entry, next);
            setTimeout(() => update(key, { saved: undefined }), SAVED_MS);
        } catch (error) {
            update(key, { releases: undefined });
            report(entry, "Couldn't change releases", error);
        }
    });
}

/** Opens the editor of an item's note, unless the item is on its way off the list, which would take the text along. */
export function editNote(entry: WatchlistEntry) {
    const { moving, note } = at(entryKey(entry));
    if (!moving && !note) update(entryKey(entry), { note: { text: entry.note ?? "", was: entry.note, sent: null, error: null } });
}

export function typeNote(key: string, text: string) {
    const { note } = at(key);
    if (note) update(key, { note: { ...note, text, error: null } });
}

export function dropNote(key: string) {
    update(key, { note: undefined });
}

const noteOf = (text: string) => text.trim() || null;

/** Saves the text in an item's editor, which closes unless something else was typed meanwhile. */
export function saveNote(entry: WatchlistEntry) {
    const key = entryKey(entry);
    const draft = at(key).note;
    if (!draft || draft.sent?.text === draft.text) return;
    const { text } = draft;
    if (draft.sent === null && noteOf(text) === draft.was) {
        dropNote(key);
        return;
    }
    const mine = { text };
    update(key, { note: { ...draft, sent: mine, error: null } });
    /** What the editor holds once this save has ended. A newer one that is under way stays so. */
    const settle = (error: string | null) => {
        const now = at(key).note;
        if (!now) return;
        const isLast = now.sent === mine && now.text === text;
        if (isLast && error === null) dropNote(key);
        else update(key, { note: { ...now, was: error === null ? noteOf(text) : undefined, sent: now.sent === mine ? null : now.sent, error: isLast ? error : now.error } });
    };
    void inTurn(key, async () => {
        try {
            const next = await rewrite(entry, { note: noteOf(text) });
            settle(null);
            confirm(entry, next);
        } catch (error) {
            settle(errorText(error));
            if (!isOpen("/watchlist")) report(entry, "Couldn't save the note", error);
        }
    });
}

/** Whether closing the tab would lose something: a write under way, or a note that was typed. */
export function useUnsavedWatches() {
    return [...work.use().values()].some(({ moving, releases, note }) => moving !== undefined || releases !== undefined || (note !== undefined && (note.sent !== null || noteOf(note.text) !== note.was)));
}

/** The watchlist. An item that is on it again has nothing to undo, wherever it was added. */
export function useWatchlist() {
    const read = watchlist.use();
    useLayoutEffect(() => {
        for (const entry of read.data?.entries ?? []) if (at(entryKey(entry)).removed) update(entryKey(entry), { removed: undefined });
    }, [read.data]);
    return read;
}

/** Undo is offered until the page is left. */
export function forgetRemoved() {
    for (const [key, { removed }] of work.get()) if (removed) update(key, { removed: undefined });
}
