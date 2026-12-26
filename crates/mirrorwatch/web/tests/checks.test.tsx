import { answers, draw, held, press, settle, words, writes } from "./pages";
import { expect, test } from "bun:test";
import { act } from "react";
import { DETAIL, OVERVIEW, WATCHLIST } from "./fixtures";

const { loadPages, Routes } = await import("../src/routes");
const { navigate } = await import("../src/lib/router");
await loadPages();

const go = async (to: string) => {
    await act(async () => navigate(to));
    await settle();
};
const ITEM_PATH = "/api/items/github/owner/tool";
const CHECK = `POST ${ITEM_PATH}/check`;
const accepted = () => new Response(null, { status: 202 });
/** Long enough for one more look at the item. */
const look = () => act(async () => new Promise((resolve) => setTimeout(resolve, 1100)));

test("a check goes on over a visit elsewhere, and a second press sends nothing", async () => {
    Object.assign(answers, { "/api/overview": OVERVIEW, "/api/watchlist": WATCHLIST, [ITEM_PATH]: DETAIL });
    navigate("/items/github/owner/tool");
    await draw(<Routes />);
    const asked = held<unknown>(null);
    answers[CHECK] = asked;
    await press("Check now");
    await go("/watchlist");
    await go("/items/github/owner/tool");
    await press("Checking…").catch(() => press("Check now"));
    expect(writes.map(({ to }) => to)).toEqual([CHECK]);
    answers[ITEM_PATH] = { ...DETAIL, last_checked_at: "2026-12-01T00:00:09Z", consecutive_failures: 1, last_error: "503" };
    await asked.release(accepted());
    await look();
    expect(words()).toContain("Failing");
    expect(words()).toContain("Check now");
});

test("a check that ended before this one doesn't count, and neither does an answer that isn't an item", async () => {
    Object.assign(answers, { "/api/overview": OVERVIEW, [ITEM_PATH]: DETAIL });
    navigate("/items/github/owner/tool");
    await draw(<Routes />);
    // Another check ended since the page was read.
    answers[ITEM_PATH] = { ...DETAIL, last_checked_at: "2026-12-01T00:00:05Z" };
    answers[CHECK] = accepted;
    await press("Check now");
    await look();
    expect(words()).not.toContain("no change");
    answers[ITEM_PATH] = {};
    await look();
    expect(words()).not.toContain("no change");
    expect(words()).toContain("Checking…");
    answers[ITEM_PATH] = { ...DETAIL, last_checked_at: "2026-12-01T00:00:10Z" };
    await look();
    expect(words()).toContain("Up · no change");
});
