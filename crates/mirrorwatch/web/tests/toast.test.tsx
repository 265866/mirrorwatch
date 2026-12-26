import "./dom";
import { afterEach, expect, test } from "bun:test";
import { clearToasts, PergolaProvider, ToastHost } from "pergola";
import { act } from "react";
import { createRoot } from "react-dom/client";

const { toastItem } = await import("../src/lib/toast");
const { Link } = await import("../src/lib/router");

const root = createRoot(document.body.appendChild(document.createElement("div")));
afterEach(async () => {
    await act(async () => clearToasts());
});
async function show(...toasts: Parameters<typeof toastItem>[]) {
    await act(async () =>
        root.render(
            <PergolaProvider link={Link}>
                <ToastHost max={2} />
            </PergolaProvider>,
        ),
    );
    await act(async () => toasts.forEach((one) => toastItem(...one)));
    return [...document.querySelectorAll(".pg-toast")];
}

test("an error interrupts a screen reader, and what went well waits its turn", async () => {
    const [good, bad] = await show([{ label: "a/b" }, "Up · no change", "ok"], [{ label: "c/d" }, "Couldn't be checked", "danger"]);
    expect(good?.getAttribute("role")).toBe("status");
    expect(bad?.getAttribute("role")).toBe("alert");
    expect(bad?.textContent).toContain("c/d · Couldn't be checked");
});

test("a newer toast about an item takes the older one's place, and names it with a link", async () => {
    const shown = await show([{ label: "a/b" }, "Check still running", "neutral", "github:a/b"], [{ label: "a/b", href: "/items/github/a/b" }, "Gone", "gone", "github:a/b"]);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.querySelector("a")?.getAttribute("href")).toBe("/items/github/a/b");
});
