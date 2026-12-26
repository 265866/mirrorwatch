import { useLayoutEffect } from "react";
import { api, errorText } from "../api/client";
import type { Kind, WatchlistEntry } from "../api/types";
import { changed, resource } from "./data";
import { overview } from "./overview";
import { inTurn, isOpen, session } from "./session";
import { itemHref } from "./status";
import { toastItem } from "./toast";

/** `GET /api/watchlist`: the watched items, and the numbers on the Settings page. */
export const watchlist = resource(api.watchlist);

export interface NoteDraft {
    text: string;
    /** The note when its editor opened. */
    was: string | null;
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

export function entryKey(entry: { kind: Kind; name: string }) {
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

/** The entry as the service last confirmed it. Changes to it are made one after another, so none sends an older value back. */
const confirmed = (entry: WatchlistEntry) => watchlist.get()?.entries.find((one) => entryKey(one) === entryKey(entry)) ?? entry;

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
function report(entry: WatchlistEntry, what: string, error: unknown) {
    toastItem({ label: entry.name, href: itemHref(entry.kind, entry.name) }, `${what}: ${errorText(error)}`, "danger");
    watchlist.changed();
}

/** Puts an item on the watchlist, or back on it. Says whether it is there now. A second press while it runs does nothing. */
export async function watch(entry: WatchlistEntry, shownOn: string): Promise<boolean> {
    const key = entryKey(entry);
    if (at(key).moving) return false;
    update(key, { moving: "adding", failed: undefined });
    return inTurn(key, async () => {
        try {
            const added = await api.addEntry(entry);
            update(key, { moving: undefined, removed: undefined });
            confirm(entry, added);
            return true;
        } catch (error) {
            update(key, { moving: undefined, failed: errorText(error) });
            if (isOpen(shownOn)) watchlist.changed();
            else report(entry, "Couldn't watch it", error);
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
        const removed = confirmed(entry);
        try {
            await api.removeEntry(entry.kind, entry.name);
            update(key, { moving: undefined, note: undefined, removed });
            confirm(entry, null);
        } catch (error) {
            update(key, { moving: undefined });
            report(entry, "Couldn't stop watching", error);
        }
    });
}

export function keepReleases(entry: WatchlistEntry, releases: boolean) {
    const key = entryKey(entry);
    if (at(key).moving || at(key).releases !== undefined) return;
    update(key, { releases, saved: undefined });
    void inTurn(key, async () => {
        const before = confirmed(entry);
        try {
            await api.editEntry(entry.kind, entry.name, { note: before.note, releases });
            update(key, { releases: undefined, saved: true });
            confirm(entry, { ...before, releases });
            setTimeout(() => update(key, { saved: undefined }), SAVED_MS);
        } catch (error) {
            update(key, { releases: undefined });
            report(entry, "Couldn't change releases", error);
        }
    });
}

export function editNote(entry: WatchlistEntry) {
    if (!at(entryKey(entry)).note) update(entryKey(entry), { note: { text: entry.note ?? "", was: entry.note, sent: null, error: null } });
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
    if (draft.sent === null && noteOf(text) === confirmed(entry).note) {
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
        else update(key, { note: { ...now, sent: now.sent === mine ? null : now.sent, error: isLast ? error : now.error } });
    };
    void inTurn(key, async () => {
        const before = confirmed(entry);
        try {
            await api.editEntry(entry.kind, entry.name, { note: noteOf(text), releases: before.releases });
            settle(null);
            confirm(entry, { ...before, note: noteOf(text) });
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
