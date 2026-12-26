import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { pack } from "../scripts/pack";

let assets: string;
beforeEach(() => {
    assets = mkdtempSync(join(tmpdir(), "mirrorwatch-pack-"));
});
afterEach(() => rmSync(assets, { recursive: true }));

test("only copies that are smaller are written", () => {
    // Brotli's built-in words shrink the second, while gzip's header alone outweighs what it saves.
    const files = { "long.js": "let a = 1;\n".repeat(50), "brotli-only.js": 'document.getElementById("a").innerHTML', "tiny.css": "a{}", "font.woff2": "font".repeat(50) };
    for (const [name, content] of Object.entries(files)) writeFileSync(join(assets, name), content);
    pack(assets);
    expect(readdirSync(assets).sort()).toEqual(["brotli-only.js", "brotli-only.js.br", "font.woff2", "long.js", "long.js.br", "long.js.gz", "tiny.css"]);
    expect(brotliDecompressSync(readFileSync(join(assets, "long.js.br"))).toString()).toBe(files["long.js"]);
    expect(gunzipSync(readFileSync(join(assets, "long.js.gz"))).toString()).toBe(files["long.js"]);
});
