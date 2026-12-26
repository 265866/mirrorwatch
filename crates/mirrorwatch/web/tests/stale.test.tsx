import { answers, draw, press } from "./pages";
import { expect, test } from "bun:test";
import { OVERVIEW, STORAGE, WATCHLIST } from "./fixtures";

const { AlertsPage } = await import("../src/pages/Alerts");
const { SettingsPage } = await import("../src/pages/Settings");
const { WatchlistPage } = await import("../src/pages/Watchlist");

const ALERTS = { alerts: [{ id: 1, item_key: null, created_at: "2026-12-01T00:00:00Z", message: "Old news", delivered_at: null, card: null }], seen_through: 1 };
const pages = {
    Alerts: { page: <AlertsPage />, path: "/api/alerts", good: ALERTS, shows: () => document.body.textContent?.includes("Old news") },
    Watchlist: { page: <WatchlistPage />, path: "/api/watchlist", good: WATCHLIST, shows: () => document.body.textContent?.includes("owner/tool") },
    Settings: { page: <SettingsPage />, path: "/api/watchlist", good: WATCHLIST, shows: () => document.querySelector("input")?.value === "60" },
};
for (const [name, { page, path, good, shows }] of Object.entries(pages))
    test(`${name} keeps its data after a failed refresh, and says that it is old`, async () => {
        Object.assign(answers, { "/api/overview": OVERVIEW, "/api/storage": STORAGE, [path]: good });
        await draw(page);
        expect(document.querySelector('[role="alert"]')).toBeNull();
        answers[path] = "the disk is full";
        await press("Refresh");
        expect(document.querySelector('[role="alert"]')?.textContent).toContain("the disk is full");
        expect(document.querySelector(".pg-strip")?.textContent).toContain("refresh failed, updated");
        expect(shows()).toBe(true);
        answers[path] = good;
        await press("Retry");
        expect(document.querySelector('[role="alert"]')).toBeNull();
    });
