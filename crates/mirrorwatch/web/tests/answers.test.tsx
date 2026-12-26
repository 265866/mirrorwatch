import { alert, DETAIL, OVERVIEW, STORAGE, WATCHLIST } from "./fixtures";
import { answers, DONE, draw, field, press, settle, type, words, writes } from "./pages";
import { expect, spyOn, test } from "bun:test";
import { act } from "react";

const { ItemPage } = await import("../src/pages/Item");
const { AlertsPage } = await import("../src/pages/Alerts");
const { OverviewPage } = await import("../src/pages/Overview");
const { SettingsPage } = await import("../src/pages/Settings");
const { WatchlistPage } = await import("../src/pages/Watchlist");
const { Shell } = await import("../src/components/Shell");
const { navigate } = await import("../src/lib/router");

const ALERTS = { alerts: [3, 2, 1].map(alert), seen_through: 3 };
const all = () => Object.assign(answers, { "/api/overview": OVERVIEW, "/api/storage": STORAGE, "/api/watchlist": WATCHLIST, "/api/alerts": ALERTS });
const pages = {
    Overview: { page: <OverviewPage />, path: "/api/overview", shows: "owner/tool" },
    Watchlist: { page: <WatchlistPage />, path: "/api/watchlist", shows: "owner/tool" },
    Alerts: { page: <AlertsPage />, path: "/api/alerts", shows: "Notice 2" },
};
const wrong = { "{}": () => Response.json({}), "an empty body": () => new Response(""), null: () => Response.json(null), HTML: () => new Response("<html>") };
for (const [name, { page, path, shows }] of Object.entries(pages))
    for (const [what, answer] of Object.entries(wrong))
        test(`${name} takes ${what} for a failed read, and keeps its data`, async () => {
            all();
            await draw(page);
            answers[path] = answer;
            await press("Refresh");
            expect(words()).toContain(shows);
            expect(words()).toContain("refresh failed");
            expect(document.querySelector('[role="alert"]')?.textContent).toContain("can't read");
            all();
            await press("Retry");
            expect(document.querySelector('[role="alert"]')).toBeNull();
        });

test("a storage read that answers with nothing leaves the draft alone", async () => {
    all();
    await draw(<SettingsPage />);
    await type(field("Region"), "eu-1");
    answers["/api/storage"] = () => Response.json({});
    // The tab comes back after a minute, which reads again at once.
    const tab = async (hidden: boolean) => {
        Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
        await settle();
    };
    await tab(true);
    const clock = spyOn(performance, "now").mockReturnValue(performance.now() + 60_000);
    await tab(false);
    clock.mockRestore();
    expect(words()).toContain("can't read");
    expect(field("Region")?.value).toBe("eu-1");
    expect(words()).toContain("Not saved yet");
    await press("Discard");
});

test("a state that only a newer service knows is neither up nor a problem", async () => {
    all();
    answers["/api/overview"] = { ...OVERVIEW, extra: 1, items: [{ ...OVERVIEW.items[0], availability: "on_hold" }] };
    await draw(<OverviewPage />);
    expect(words()).toContain("On hold");
    expect(words()).toContain("0 up · 1 in another state");
});

test("a direct visit to Alerts marks only the new ones, and a refused marker is sent again", async () => {
    all();
    answers["/api/alerts"] = { alerts: [6, 5, 4].map(alert), seen_through: 5 };
    let marks = 0;
    answers["PUT /api/alerts/seen"] = () => {
        marks += 1;
        return Response.json({});
    };
    navigate("/alerts");
    await draw(
        <Shell>
            <AlertsPage />
        </Shell>,
    );
    expect([...document.querySelectorAll("[data-unread]")]).toHaveLength(1);
    await press("Refresh");
    expect(marks).toBeGreaterThan(1);
    await act(async () => navigate("/"));
    expect(document.querySelector('.pg-sidebar a[href="/alerts"]')?.textContent).toContain("1 new");
});

test("an item's page refuses an answer about another item", async () => {
    all();
    const other = { ...DETAIL, key: "github:owner/other", name: "owner/other" };
    answers["/api/items/github/owner/tool"] = other;
    navigate("/items/github/owner/tool");
    await draw(<ItemPage kind="github" name="owner/tool" rest={[]} />);
    expect(document.querySelector("h1")?.textContent).toBe("owner/tool");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("something other than owner/tool");
    answers["POST /api/items/github/owner/tool/check"] = "stop here";
    await press("Check now");
    expect(writes.map(({ to }) => to)).toEqual(["POST /api/items/github/owner/tool/check"]);
});

test("Watch again takes the note the service has by then", async () => {
    all();
    const gone = { ...DETAIL, watched: false };
    answers["/api/overview"] = { ...OVERVIEW, items: [{ ...OVERVIEW.items[0], watched: false }] };
    answers["/api/items/github/owner/tool"] = gone;
    answers["POST /api/watchlist"] = DONE;
    navigate("/items/github/owner/tool");
    await draw(<ItemPage kind="github" name="owner/tool" rest={[]} />);
    answers["/api/items/github/owner/tool"] = { ...gone, note: "updated elsewhere", releases_kept: false };
    await press("Watch again");
    expect(writes.map(({ body }) => body)).toEqual([{ kind: "github", name: "owner/tool", note: "updated elsewhere", releases: false }]);
});
