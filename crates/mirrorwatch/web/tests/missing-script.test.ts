import { expect, test } from "bun:test";
import { asMissingScript, MissingScript } from "../src/components/ReloadBoundary";

const FETCH_FAILURES = {
    Chromium: "Failed to fetch dynamically imported module: https://host/assets/Diff-1a2b.js",
    Firefox: "error loading dynamically imported module: https://host/assets/Diff-1a2b.js",
    Safari: "Importing a module script failed.",
};
for (const [browser, message] of Object.entries(FETCH_FAILURES))
    test(`${browser}'s failed import is a missing script`, () => {
        const error = new TypeError(message);
        const missing = asMissingScript(error, "gone");
        expect(missing).toBeInstanceOf(MissingScript);
        expect((missing as Error).cause).toBe(error);
    });

test("an error a script threw as it started is passed on as it is", () => {
    for (const error of [new TypeError("x is not a function"), new RangeError("bad table"), "text", undefined]) expect(asMissingScript(error, "gone")).toBe(error);
});
