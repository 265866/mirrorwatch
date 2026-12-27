import "./dom";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { hydrateRoot } from "react-dom/client";
import { App } from "../src/App";
import { SIDEBAR_KEY } from "../src/components/Shell";

const realFetch = globalThis.fetch;
beforeAll(() => {
    globalThis.fetch = mock(() => new Promise(() => undefined)) as unknown as typeof fetch;
});
afterAll(() => {
    globalThis.fetch = realFetch;
});

const drawn = Bun.spawnSync(["bun", join(import.meta.dir, "../scripts/draw.tsx")], { env: { ...process.env, NODE_ENV: "production" } }).stdout.toString();
const [, script = ""] = /<script>(.*)<\/script>$/.exec(drawn) ?? [];

test("the app takes over the drawn Overview as it is", async () => {
    document.body.innerHTML = drawn;
    new Function(script)();
    const app = document.querySelector("#app") as HTMLElement;
    const main = app.querySelector("#pg-main");
    expect(main?.textContent).toContain("Loading the overview");
    const errors: unknown[] = [];
    await act(async () => void hydrateRoot(app, <App />, { onRecoverableError: (error) => errors.push(error) }));
    expect(errors).toEqual([]);
    expect(app.querySelector("#pg-main")).toBe(main);
});

test("the sidebar is drawn as this browser keeps it", () => {
    const isFolded = (folded: string | null) => {
        document.body.innerHTML = drawn;
        if (folded === null) localStorage.removeItem(SIDEBAR_KEY);
        else localStorage.setItem(SIDEBAR_KEY, folded);
        new Function(script)();
        return document.querySelector<HTMLElement>("#app .pg-shell")?.dataset.collapsed === "true";
    };
    expect(isFolded(null)).toBe(false);
    expect(isFolded("false")).toBe(false);
    expect(isFolded("true")).toBe(true);
    localStorage.removeItem(SIDEBAR_KEY);
});
