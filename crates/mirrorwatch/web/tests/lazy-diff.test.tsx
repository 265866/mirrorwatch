import "./dom";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

// What a browser does with a script the server no longer has. Async, since Bun fails only the first
// import of a module that throws at once, where a browser fails each.
mock.module("../src/components/Diff", async () => {
    throw new TypeError("Failed to fetch dynamically imported module");
});
const { FileView, PatchView, TextDiff } = await import("../src/components/LazyDiff");

let root: Root;
afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
});

const views = {
    FileView: <FileView name="a.ts" contents="let a = 1;" />,
    PatchView: <PatchView patch="" truncated={false} />,
    TextDiff: <TextDiff name="a.ts" before="a" after="b" />,
};
for (const [name, view] of Object.entries(views))
    test(`${name} offers a reload when its script is gone, and the page around it stays`, async () => {
        // React reports the error it hands to the boundary.
        const logged = spyOn(console, "error").mockImplementation(() => {});
        const reload = spyOn(window.location, "reload").mockImplementation(() => {});
        root = createRoot(document.body.appendChild(document.createElement("div")));
        await act(async () =>
            root.render(
                <>
                    <h1>Makefile</h1>
                    {view}
                </>,
            ),
        );
        expect(document.querySelector("h1")?.textContent).toBe("Makefile");
        expect(document.querySelector('[role="alert"]')?.textContent).toContain("couldn't load");
        const button = document.querySelector("button");
        expect(button?.textContent).toBe("Reload");
        await act(async () => button?.click());
        expect(reload).toHaveBeenCalledTimes(1);
        reload.mockRestore();
        logged.mockRestore();
    });
