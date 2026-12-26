import { answers, DONE, draw, field, held, leave, press, settle, type, words, writes } from "./pages";
import { beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { StorageSettings } from "../src/api/types";
import { OVERVIEW, STORAGE, WATCHLIST } from "./fixtures";

const { loadPages, Routes } = await import("../src/routes");
const { navigate } = await import("../src/lib/router");
await loadPages();

const go = async (to: string) => {
    await act(async () => navigate(to));
    await settle();
};
const dialog = () => document.querySelector('[role="alertdialog"]');
const limit = () => field("Upload limit");
const submit = async () => {
    await act(async () => document.querySelector<HTMLFormElement>("#storage-form")?.requestSubmit());
    await settle();
};
let settings: StorageSettings;
beforeEach(async () => {
    settings = STORAGE.settings;
    Object.assign(answers, { "/api/overview": OVERVIEW, "/api/watchlist": WATCHLIST, "/api/storage": () => ({ ...STORAGE, settings }) });
    answers["PUT /api/storage"] = (body: StorageSettings) => {
        settings = body;
        return DONE();
    };
    navigate("/settings");
    await draw(<Routes />);
});

test("what was saved shows, also when the service can't be read after it", async () => {
    await type(limit(), "27");
    answers["/api/storage"] = "the disk is full";
    await submit();
    expect(settings.upload_mbps).toBe(27);
    expect(limit()?.value).toBe("27");
    expect(words()).not.toContain("Not saved yet");
});

test("going back to the old value while a save runs is an edit, and leaving asks", async () => {
    const saving = held<unknown>(null);
    answers["PUT /api/storage"] = saving;
    await type(limit(), "44");
    await submit();
    await type(limit(), "0");
    expect(words()).toContain("Not saved yet");
    await act(async () => navigate("/alerts"));
    await settle();
    expect(dialog()).not.toBeNull();
    await press("Stay");
    settings = { ...settings, upload_mbps: 44 };
    await saving.release(DONE());
    expect(limit()?.value).toBe("0");
    expect(words()).toContain("Not saved yet");
    await press("Discard");
    expect(limit()?.value).toBe("44");
});

test("a save that fails after the page was left says so, and keeps the draft with its error", async () => {
    const saving = held<unknown>(null);
    answers["PUT /api/storage"] = saving;
    await type(limit(), "31");
    await submit();
    await go("/watchlist");
    if (dialog()) await press("Leave");
    expect(window.location.pathname).toBe("/watchlist");
    await saving.release("store failed");
    expect(words()).toContain("store failed");
    await go("/settings");
    expect(limit()?.value).toBe("31");
    expect(words()).toContain("store failed");
    await press("Discard");
});

for (const [typed, value] of [["1e2", 100], ["14.0", 14], ["0x10", null], ["40.5", null], ["100001", null]] as const)
    test(`the upload limit ${typed} is ${value === null ? "refused by the field and by Save" : `saved as ${value}`}`, async () => {
        await type(limit(), typed);
        await leave(limit());
        await submit();
        expect(limit()?.getAttribute("aria-invalid") === "true").toBe(value === null);
        expect(writes.map(({ body }) => (body as StorageSettings).upload_mbps)).toEqual(value === null ? [] : [value]);
        if (value === null) await press("Discard");
    });
