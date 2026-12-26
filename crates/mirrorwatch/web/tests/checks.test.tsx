import { answers, draw, held, key, press, settle, words, writes } from "./pages";
import { expect, test } from "bun:test";
import { act } from "react";
import { checked, DETAIL, OVERVIEW, WATCHLIST } from "./fixtures";

const { loadPages, Routes } = await import("../src/routes");
const { navigate } = await import("../src/lib/router");
await loadPages();

const go = async (to: string) => {
    await act(async () => navigate(to));
    await settle();
};
const ITEM_PATH = "/api/items/github/owner/tool";
const CHECK = `POST ${ITEM_PATH}/check`;
const accepted = (request: number) => () => Response.json({ request }, { status: 202 });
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
    answers[ITEM_PATH] = { ...DETAIL, consecutive_failures: 1, last_error: "503", requested_checks: [{ ...checked(4), consecutive_failures: 1 }] };
    await asked.release(accepted(4)());
    await look();
    expect(words()).toContain("Failing");
    expect(words()).toContain("Check now");
});

test("only the check for this request says how it ended", async () => {
    Object.assign(answers, { "/api/overview": OVERVIEW, [ITEM_PATH]: DETAIL, [CHECK]: accepted(7) });
    navigate("/items/github/owner/tool");
    await draw(<Routes />);
    await press("Check now");
    // The pass that was running worked, and so did the check another device asked for.
    answers[ITEM_PATH] = { ...DETAIL, last_checked_at: "2026-12-01T00:00:05Z", requested_checks: [checked(6)] };
    await look();
    expect(words()).not.toContain("no change");
    answers[ITEM_PATH] = {};
    await look();
    expect(words()).not.toContain("no change");
    expect(words()).toContain("Checking…");
    // This one failed, and the one after it worked again before the page looked.
    answers[ITEM_PATH] = { ...DETAIL, last_checked_at: "2026-12-01T00:00:10Z", requested_checks: [checked(6), { ...checked(7), consecutive_failures: 1 }, { ...checked(9), recovered: true }] };
    await look();
    expect(words()).toContain("Failing · 1 check in a row");
    expect(words()).not.toContain("Back up");
});

test("after a check that kept a new commit, Code shows and pins that one", async () => {
    const [before, after] = ["a".repeat(40), "b".repeat(40)] as const;
    const change = (oid: string, previous_oid: string | null) => [{ ref: "refs/heads/main", oid, previous_oid, forced: false }];
    const older = { name: "20261201T000000Z", taken_at: "2026-12-01T00:00:00Z", changes: change(before, null) };
    const newer = { name: "20261202T000000Z", taken_at: "2026-12-02T00:00:00Z", changes: change(after, before) };
    const at = (oid: string, snapshot: string) => [{ ref: "refs/heads/main", oid, snapshot }];
    Object.assign(answers, {
        "/api/overview": OVERVIEW,
        [CHECK]: accepted(1),
        [ITEM_PATH]: { ...DETAIL, snapshots: [older] },
        [`${ITEM_PATH}/refs`]: () => at(...(writes.length ? [after, newer.name] as const : [before, older.name] as const)),
        [`${ITEM_PATH}/refs?snapshot=${older.name}`]: at(before, older.name),
        [`${ITEM_PATH}/refs?snapshot=${newer.name}`]: at(after, newer.name),
    });
    for (const oid of [before, after]) {
        answers[`${ITEM_PATH}/tree?oid=${oid}&path=`] = [{ name: "a.txt", path: "a.txt", type: "blob", size: 1 }];
        answers[`${ITEM_PATH}/log?oid=${oid}&skip=0`] = { commits: [], more: false };
    }
    navigate("/items/github/owner/tool");
    await draw(<Routes />);
    const archive = () => document.querySelector<HTMLAnchorElement>('a[href*="/archive?oid="]')?.search;
    expect(archive()).toBe(`?oid=${before}`);
    await press("Check now");
    answers[ITEM_PATH] = { ...DETAIL, versions: 3, last_checked_at: "2026-12-02T00:00:05Z", snapshots: [newer, older], requested_checks: [{ ...checked(1), copied: true }] };
    await look();
    await settle();
    expect(words()).toContain("Up · copied");
    expect(archive()).toBe(`?oid=${after}`);
    await key(document.body, "y");
    expect(window.location.search).toBe(`?oid=${after}`);
});
