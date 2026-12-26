import { answers, DONE, draw, field, held, key, leave, press, settle, type, words, writes } from "./pages";
import { beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { Settings } from "../src/api/types";
import { OVERVIEW, STORAGE, WATCHLIST } from "./fixtures";

const { loadPages, Routes } = await import("../src/routes");
const { navigate } = await import("../src/lib/router");
await loadPages();

const go = async (to: string) => {
    await act(async () => navigate(to));
    await settle();
};
let settings: Settings;
const saves = () => writes.map(({ body }) => body as Settings);
const row = (label: string) => field(label)?.closest(".pg-setting")?.textContent;
const enter = async (label: string, value: string) => {
    await type(field(label), value);
    await leave(field(label));
};
beforeEach(async () => {
    settings = WATCHLIST.settings;
    const save = (body: Settings) => {
        settings = body;
        return DONE();
    };
    Object.assign(answers, { "/api/overview": OVERVIEW, "/api/storage": STORAGE, "/api/watchlist": () => ({ ...WATCHLIST, settings }), "PUT /api/settings": save });
    navigate("/settings");
    await draw(<Routes />);
});

test("two numbers in a row are both kept, also while the first is read back", async () => {
    const readBack = held({ ...WATCHLIST, settings: { ...WATCHLIST.settings, interval_minutes: 71 } });
    const save = answers["PUT /api/settings"] as (body: Settings) => Response;
    const now = answers["/api/watchlist"];
    answers["PUT /api/settings"] = (body: Settings) => {
        answers["/api/watchlist"] = writes.length === 1 ? readBack : now;
        return save(body);
    };
    await enter("Check every", "71");
    await enter("Alert below", "4");
    await readBack.release();
    expect(saves().map(({ interval_minutes, min_free_gb }) => [interval_minutes, min_free_gb])).toEqual([[71, 5], [71, 4]]);
    expect(settings).toMatchObject({ interval_minutes: 71, min_free_gb: 4 });
    expect([field("Check every")?.value, field("Alert below")?.value]).toEqual(["71", "4"]);
});

test("Enter again while a number is saved sends it once", async () => {
    const saving = held<unknown>(null);
    answers["PUT /api/settings"] = saving;
    await type(field("Check every"), "67");
    await key(field("Check every"), "Enter");
    await key(field("Check every"), "Enter");
    settings = { ...settings, interval_minutes: 67 };
    await saving.release(DONE());
    expect(saves()).toHaveLength(1);
});

test("Saved is only said of the number on screen", async () => {
    const saving = held<unknown>(null);
    answers["PUT /api/settings"] = saving;
    await type(field("Check every"), "65");
    await key(field("Check every"), "Enter");
    await type(field("Check every"), "66");
    settings = { ...settings, interval_minutes: 65 };
    await saving.release(DONE());
    expect(field("Check every")?.value).toBe("66");
    expect(row("Check every")).not.toContain("Saved");
    answers["PUT /api/settings"] = (body: Settings) => {
        settings = body;
        return DONE();
    };
    await leave(field("Check every"));
    expect(settings.interval_minutes).toBe(66);
    expect(row("Check every")).toContain("Saved");
});

test("a number that fails after the page was left says so there, and is still typed on return", async () => {
    const saving = held<unknown>(null);
    answers["PUT /api/settings"] = saving;
    await enter("Check every", "68");
    await go("/watchlist");
    await saving.release("store failed");
    expect(words()).toContain("Check every wasn't saved");
    await go("/settings");
    expect(field("Check every")?.value).toBe("68");
    expect(words()).toContain("store failed");
    await key(field("Check every"), "Escape");
    expect(field("Check every")?.value).toBe("60");
});

test("after a save whose answer was lost, the next one keeps what it did", async () => {
    const lost = held<unknown>(null);
    answers["PUT /api/settings"] = (body: Settings) => {
        settings = body;
        return writes.length === 1 ? lost() : DONE();
    };
    await enter("Check every", "77");
    await enter("Alert below", "4");
    await lost.release("the line dropped");
    await settle();
    expect(settings).toMatchObject({ interval_minutes: 77, min_free_gb: 4 });
    expect(words()).not.toContain("the line dropped");
    settings = { ...settings, interval_minutes: 80 };
    await press("Refresh");
    expect(field("Check every")?.value).toBe("80");
});

test("a number is saved over what another device has changed", async () => {
    settings = { ...settings, interval_minutes: 71 };
    await enter("Alert below", "3");
    expect(saves()).toEqual([{ ...WATCHLIST.settings, interval_minutes: 71, min_free_gb: 3 }]);
    expect(field("Check every")?.value).toBe("71");
});

test("nothing is saved while the service can't say what it holds", async () => {
    answers["/api/watchlist"] = "the disk is full";
    await enter("Alert below", "3");
    expect(saves()).toEqual([]);
    expect(field("Alert below")?.value).toBe("3");
    expect(row("Alert below")).toContain("the disk is full");
    await key(field("Alert below"), "Escape");
});

test("an emptied field isn't the 0 that was just saved", async () => {
    const saving = held<unknown>(null);
    answers["PUT /api/settings"] = saving;
    await type(field("Alert below"), "0");
    await key(field("Alert below"), "Enter");
    await type(field("Alert below"), "");
    await saving.release(DONE());
    expect(field("Alert below")?.value).toBe("");
    expect(row("Alert below")).not.toContain("Saved");
    await key(field("Alert below"), "Escape");
});
