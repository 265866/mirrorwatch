import { answers, draw } from "./pages";
import { expect, test } from "bun:test";
import { OVERVIEW, WATCHLIST } from "./fixtures";

const { OverviewPage } = await import("../src/pages/Overview");
const { WatchlistPage } = await import("../src/pages/Watchlist");

const heads = () => [...document.querySelectorAll('table [role="columnheader"]')].filter((head) => !head.closest("[aria-hidden]")).map((head) => head.getAttribute("aria-label") ?? head.textContent);

test("a screen reader hears the name of each column of the Overview and the Watchlist", async () => {
    Object.assign(answers, { "/api/overview": OVERVIEW, "/api/watchlist": WATCHLIST });
    await draw(<OverviewPage />);
    expect(heads()).toEqual(["Item", "Status", "Reason", "Rewritten", "Note", "Last copy", "Size"]);
    expect(document.querySelector('th[scope="row"] a')?.getAttribute("href")).toBe("/items/github/owner/tool");
    await draw(<WatchlistPage />);
    expect(heads().slice(-5)).toEqual(["Item", "Status", "Note", "Releases", "Actions"]);
});
