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

test("an item on its way off the list can't be edited", async () => {
    const removal = held<unknown>(null);
    answers["DELETE /api/watchlist/github/owner/tool"] = removal;
    await press("Stop watching owner/tool");
    await press("Edit the note for owner/tool");
    expect(field("Note for owner/tool")).toBeNull();
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Keep releases for owner/tool"]')?.click());
    await removal.release("no room");
    expect(writes).toHaveLength(1);
    await press("Edit the note for owner/tool");
    expect(field("Note for owner/tool")).not.toBeNull();
    await key(field("Note for owner/tool"), "Escape");
});

test("Undo restores what another device changed, and an edit keeps it", async () => {
    list = [{ ...TOOL, note: "updated elsewhere", releases: false }, { ...OTHER, note: "also updated" }];
    await press("Stop watching owner/tool");
    await act(async () => undo()[0]?.click());
    await settle();
    expect(writes.at(-1)?.body).toEqual({ ...TOOL, note: "updated elsewhere", releases: false });
    answers["PUT /api/watchlist/github/owner/other"] = DONE;
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Keep releases for owner/other"]')?.click());
    await settle();
    expect(writes.at(-1)?.body).toEqual({ note: "also updated", releases: false });
});

test("a change whose answer was lost is what Undo restores", async () => {
    const lost = held<unknown>(null);
    answers["PUT /api/watchlist/github/owner/tool"] = () => {
        list = [{ ...TOOL, releases: false }, OTHER];
        return lost();
    };
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Keep releases for owner/tool"]')?.click());
    await press("Stop watching owner/tool");
    await lost.release("the line dropped");
    await settle();
    await act(async () => undo()[0]?.click());
    await settle();
    expect(writes.at(-1)).toEqual({ to: "POST /api/watchlist", body: { ...TOOL, releases: false } });
});

test("a removal whose answer was lost still offers Undo", async () => {
    answers["DELETE /api/watchlist/github/owner/tool"] = () => {
        deleted("owner/tool");
        return "the line dropped";
    };
    await press("Stop watching owner/tool");
    expect(watched("owner/tool")).toBe(false);
    expect(undo()).toHaveLength(1);
    await go("/settings");
});

test("a note goes back to the old text also after a save whose answer was lost", async () => {
    answers["PUT /api/watchlist/github/owner/tool"] = "the line dropped";
    await press("Edit the note for owner/tool");
    await type(field("Note for owner/tool"), "new");
    await key(field("Note for owner/tool"), "Enter");
    answers["PUT /api/watchlist/github/owner/tool"] = DONE;
    await type(field("Note for owner/tool"), "A tool");
    await key(field("Note for owner/tool"), "Enter");
    expect(writes.map(({ body }) => (body as WatchlistEntry).note)).toEqual(["new", "A tool"]);
});

/** Types a name that exists on GitHub, and waits for the lookup. */
const enter = async (name: string) => {
    answers[`/api/lookup?${new URLSearchParams({ name })}`] = { github: "found", huggingface: "missing" };
    await type(field("Repository or model to add"), name);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
};

test("an add that ends while the next one is typed leaves that alone", async () => {
    await enter("owner/first");
    const adding = held<unknown>(null);
    answers["POST /api/watchlist"] = adding;
    await press("Add owner/first");
    await enter("owner/second");
    await type(field("Note"), "second entry");
    await adding.release(added({ kind: "github", name: "owner/first", note: null, releases: true }));
    expect(watched("owner/first")).toBe(true);
    expect(field("Repository or model to add")?.value).toBe("owner/second");
    expect(field("Note")?.value).toBe("second entry");
});

test("an add keeps what was sent with it, and the next one starts without that", async () => {
    await enter("owner/sixth");
    await type(field("Note"), "only for the sixth");
    const releases = () => document.querySelector<HTMLElement>('.add-options [role="switch"]');
    await act(async () => releases()?.click());
    expect(releases()?.getAttribute("aria-checked")).toBe("false");
    const adding = held<unknown>(null);
    answers["POST /api/watchlist"] = adding;
    await press("Add owner/sixth");
    expect(field("Note")?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => releases()?.click());
    expect(releases()?.getAttribute("aria-checked")).toBe("false");
    await enter("owner/seventh");
    expect(field("Note")?.value).toBe("");
    expect(field("Note")?.getAttribute("aria-disabled")).toBeNull();
    expect(releases()?.getAttribute("aria-checked")).toBe("true");
    await adding.release(added({ kind: "github", name: "owner/sixth", note: "only for the sixth", releases: false }));
    expect(field("Repository or model to add")?.value).toBe("owner/seventh");
    expect(field("Note")?.value).toBe("");
    expect(releases()?.getAttribute("aria-checked")).toBe("true");
});
test("an add that fails while the next one is typed says which one", async () => {
    await enter("owner/third");
    const adding = held<unknown>(null);
    answers["POST /api/watchlist"] = adding;
    await press("Add owner/third");
    await enter("owner/fourth");
    await adding.release("no room for it");
    expect(words()).toContain("owner/third · Couldn't watch it: no room for it");
    expect(field("Repository or model to add")?.value).toBe("owner/fourth");
});

test("an answer about another item than the one added isn't taken", async () => {
    await enter("owner/fifth");
    answers["POST /api/watchlist"] = () => added({ kind: "github", name: "owner/stray", note: null, releases: true });
    list = TWO.entries;
    await press("Add owner/fifth");
    expect(words()).toContain("something other than owner/fifth");
    expect(field("Repository or model to add")?.value).toBe("owner/fifth");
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
