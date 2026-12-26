import "./dom";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ReloadBoundary } from "../src/components/ReloadBoundary";

const diffs = await import("@pierre/diffs");
// The languages whose scripts the server no longer has.
let gone: string[] = [];
mock.module("@pierre/diffs", () => ({
    ...diffs,
    getSharedHighlighter: async ({ langs }: { langs: string[] }) => {
        if (langs.some((lang) => gone.includes(lang))) throw new TypeError("Failed to fetch dynamically imported module");
    },
}));
const { PatchView } = await import("../src/components/Diff");

const RENAMED = `diff --git a/one.py b/one.rs
similarity index 60%
rename from one.py
rename to one.rs
index 1111111..2222222 100644
--- a/one.py
+++ b/one.rs
@@ -1,2 +1,2 @@
 a
-b
+c
`;
const PICTURE = `diff --git a/dot.png b/dot.png
index 1111111..2222222 100644
Binary files a/dot.png and b/dot.png differ
`;

let root: Root;
const logged = spyOn(console, "error").mockImplementation(() => {});
afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
});
async function show(view: ReactNode) {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<ReloadBoundary>{view}</ReloadBoundary>));
    return document.querySelector('[role="alert"]')?.textContent ?? "";
}

test("a renamed file offers a reload when its old name's language is gone", async () => {
    gone = ["python"];
    expect(await show(<PatchView patch={RENAMED} truncated={false} />)).toContain("couldn't load");
});

test("a picture needs no highlighter", async () => {
    gone = ["python", "text"];
    expect(await show(<PatchView patch={PICTURE} truncated={false} />)).toBe("");
    const toggle = document.querySelector<HTMLButtonElement>(".diff-file-toggle");
    await act(async () => toggle?.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain("Binary file");
});

test("another error isn't put down to an upgrade", async () => {
    const Broken = () => {
        throw new RangeError("bad width");
    };
    const said = await show(<Broken />);
    expect(said).toContain("Something went wrong in this view.");
    expect(said).not.toContain("updated");
    expect(logged).toHaveBeenCalled();
});
