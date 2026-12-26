import "./dom";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

const alert = (id: number) => ({ id, item_key: null, created_at: "2026-12-01T00:00:00Z", message: "Notice", delivered_at: null, card: null });
const answers: Record<string, unknown> = {
    "/api/alerts": { alerts: [alert(3), alert(2), alert(1)], seen_through: 1 },
    "/api/overview": { version: "1.2.3", items: [] },
};
const realFetch = globalThis.fetch;
beforeAll(() => {
    globalThis.fetch = mock(async (path: string) => Response.json(answers[path])) as unknown as typeof fetch;
});
afterAll(() => {
    globalThis.fetch = realFetch;
});

const { PergolaProvider } = await import("pergola");
const { Shell } = await import("../src/components/Shell");
const { Link, navigate } = await import("../src/lib/router");

test("the frame marks the page, counts new alerts and keeps an item under Overview", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
        root.render(
            <PergolaProvider link={Link}>
                <Shell>
                    <h1>Page</h1>
                </Shell>
            </PergolaProvider>,
        ),
    );
    const sidebar = document.querySelector(".pg-sidebar");
    const current = () => [...(sidebar?.querySelectorAll('[aria-current="page"]') ?? [])].map((link) => link.textContent);
    const alerts = () => sidebar?.querySelector('a[href="/alerts"]')?.textContent ?? "";
    expect(current()).toEqual(["Overview"]);
    expect(alerts()).toContain("2 new since your last visit");
    expect(sidebar?.textContent).toContain("v1.2.3");
    await act(async () => navigate("/items/github/a/b"));
    expect(current()).toEqual(["Overview"]);
    await act(async () => navigate("/alerts"));
    expect(alerts()).not.toContain("new since");
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true })));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Go to Watchlist");
    await act(async () => root.unmount());
});
