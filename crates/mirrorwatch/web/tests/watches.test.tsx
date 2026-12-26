import { answers, DONE, draw, field, held, key, leave, press, settle, type, words, writes } from "./pages";
import { beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { WatchlistEntry } from "../src/api/types";
import { OVERVIEW, TWO, WATCHLIST } from "./fixtures";

const { loadPages, Routes } = await import("../src/routes");
const { navigate } = await import("../src/lib/router");
await loadPages();

const go = async (to: string) => {
    await act(async () => navigate(to));
    await settle();
};
/** The service's list, which its own writes change. */
let list: WatchlistEntry[];
const [TOOL, OTHER] = TWO.entries as [WatchlistEntry, WatchlistEntry];
const deleted = (name: string) => {
    list = list.filter((one) => one.name !== name);
    return DONE();
};
const added = (entry: WatchlistEntry) => {
    list = [...list, entry];
    return Response.json(entry, { status: 201 });
};
beforeEach(async () => {
    list = TWO.entries;
    const read = () => ({ ...WATCHLIST, entries: list });
    Object.assign(answers, { "/api/overview": OVERVIEW, "/api/watchlist": read, "DELETE /api/watchlist/github/owner/tool": () => deleted("owner/tool"), "POST /api/watchlist": added });
    navigate("/watchlist");
    await draw(<Routes />);
});
const undo = () => [...document.querySelectorAll("button")].filter((one) => one.textContent?.startsWith("Undo"));
const watched = (name: string) => document.querySelector(`[aria-label="Stop watching ${name}"]`) !== null;

test("a list read before a removal doesn't bring the item back", async () => {
    const old = held({ ...WATCHLIST, entries: TWO.entries });
    answers["/api/watchlist"] = old;
    await press("Refresh");
    answers["/api/watchlist"] = () => ({ ...WATCHLIST, entries: list });
    await press("Stop watching owner/tool");
    await old.release();
    expect(watched("owner/tool")).toBe(false);
    expect(undo()).toHaveLength(1);
    await go("/settings");
});

test("a removal that ends after a visit elsewhere shows on the new page, with Undo", async () => {
    const removal = held<unknown>(null);
    answers["DELETE /api/watchlist/github/owner/tool"] = removal;
    await press("Stop watching owner/tool");
    await go("/settings");
    await go("/watchlist");
    await removal.release(deleted("owner/tool"));
    expect(watched("owner/tool")).toBe(false);
    expect(undo()).toHaveLength(1);
    await go("/settings");
});

test("a removal stays gone when the list can't be read after it", async () => {
    answers["DELETE /api/watchlist/github/owner/tool"] = () => {
        answers["/api/watchlist"] = "the disk is full";
        return deleted("owner/tool");
    };
    await press("Stop watching owner/tool");
    expect(watched("owner/tool")).toBe(false);
    expect(undo()).toHaveLength(1);
    await go("/settings");
});

test("a second press while it runs sends nothing, for a removal and for Undo", async () => {
    const removal = held<unknown>(null);
    answers["DELETE /api/watchlist/github/owner/tool"] = removal;
    await press("Stop watching owner/tool");
    await press("Stop watching owner/tool");
    await removal.release(deleted("owner/tool"));
    const restore = held<unknown>(null);
    answers["POST /api/watchlist"] = restore;
    const [button] = undo();
    await act(async () => {
        button?.click();
        button?.click();
    });
    await settle();
    await restore.release(added(TOOL));
    expect(writes.map(({ to }) => to)).toEqual(["DELETE /api/watchlist/github/owner/tool", "POST /api/watchlist"]);
    expect(watched("owner/tool")).toBe(true);
});

test("Undo restores the releases setting that was being saved, and gives the focus back", async () => {
    const saving = held<unknown>(null);
    answers["PUT /api/watchlist/github/owner/tool"] = saving;
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Keep releases for owner/tool"]')?.click());
    await press("Stop watching owner/tool");
    list = [{ ...TOOL, releases: false }, OTHER];
    await saving.release(DONE());
    await act(async () => undo()[0]?.focus());
    await act(async () => undo()[0]?.click());
    await settle();
    expect(writes.at(-1)).toEqual({ to: "POST /api/watchlist", body: { ...TOOL, releases: false } });
    expect(document.activeElement?.textContent).toContain("owner/tool");
});

test("an item that was watched again elsewhere has no old Undo left", async () => {
    await press("Stop watching owner/tool");
    list = [OTHER, { ...TOOL, note: "second time", releases: false }];
    await press("Refresh");
    expect(watched("owner/tool")).toBe(true);
    list = [OTHER];
    await press("Refresh");
    expect(watched("owner/tool")).toBe(false);
    expect(undo()).toHaveLength(0);
});

test("a note that is saved late leaves another row's editor alone", async () => {
    const first = held<unknown>(null);
    answers["PUT /api/watchlist/github/owner/tool"] = first;
    await press("Edit the note for owner/tool");
    await type(field("Note for owner/tool"), "first");
    await leave(field("Note for owner/tool"));
    await press("Edit the note for owner/other");
    await type(field("Note for owner/other"), "second");
    list = [{ ...TOOL, note: "first" }, OTHER];
    await first.release(DONE());
    expect(field("Note for owner/tool")).toBeNull();
    expect(field("Note for owner/other")?.value).toBe("second");
    expect(document.activeElement).toBe(field("Note for owner/other"));
    answers["PUT /api/watchlist/github/owner/other"] = "no room";
    await key(field("Note for owner/other"), "Enter");
    expect(field("Note for owner/other")?.value).toBe("second");
    expect(words()).toContain("no room");
    await key(field("Note for owner/other"), "Escape");
    expect(field("Note for owner/other")).toBeNull();
});

test("what is typed while a note is saved stays an edit", async () => {
    const saving = held<unknown>(null);
    answers["PUT /api/watchlist/github/owner/tool"] = saving;
    await press("Edit the note for owner/tool");
    await type(field("Note for owner/tool"), "one");
    await key(field("Note for owner/tool"), "Enter");
    await type(field("Note for owner/tool"), "one two");
    await saving.release(DONE());
    expect(field("Note for owner/tool")?.value).toBe("one two");
    answers["PUT /api/watchlist/github/owner/tool"] = DONE;
    await key(field("Note for owner/tool"), "Enter");
    expect(writes.map(({ body }) => (body as WatchlistEntry).note)).toEqual(["one", "one two"]);
    expect(field("Note for owner/tool")).toBeNull();
});

test("an add that ends on another page leaves that page open, and says what came of it", async () => {
    Object.assign(answers, { "/api/lookup?name=owner%2Fnew": { github: "found", huggingface: "missing" } });
    await go("/settings");
    await go("/watchlist?add=github%3Aowner%2Fnew");
    await new Promise((resolve) => setTimeout(resolve, 450));
    await settle();
    const adding = held<unknown>(null);
    answers["POST /api/watchlist"] = adding;
    await press("Add owner/new");
    await go("/settings");
    await adding.release(added({ kind: "github", name: "owner/new", note: null, releases: true }));
    expect(window.location.pathname).toBe("/settings");
    expect(words()).toContain("Added");
});
