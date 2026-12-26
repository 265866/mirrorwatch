import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { themeScript } from "pergola/theme-script";
import { THEME } from "../src/lib/theme";

test("index.html sets the saved theme before the first paint, from the key the app writes", () => {
    const page = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
    const script = /<script>\n([\s\S]*?)<\/script>/.exec(page)?.[1];
    expect(script).toBe(themeScript(THEME));
});
