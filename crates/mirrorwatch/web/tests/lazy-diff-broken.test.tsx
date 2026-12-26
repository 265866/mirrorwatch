import "./dom";
import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

// A renderer whose script arrives and then throws as it starts.
mock.module("../src/components/Diff", async () => {
    throw new RangeError("bad width");
});
const { FileView } = await import("../src/components/LazyDiff");
const logged = spyOn(console, "error").mockImplementation(() => {});
afterAll(() => logged.mockRestore());

test("a renderer that fails to start offers a reload without blaming an upgrade", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(<FileView name="a.ts" contents="let a = 1;" />));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Something went wrong in this view.");
    expect(document.querySelector("button")?.textContent).toBe("Reload");
    await act(async () => root.unmount());
});
