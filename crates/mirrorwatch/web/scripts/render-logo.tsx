#!/usr/bin/env bun
// Renders the dashboard's brand mark, IconMark from src/components/icons.tsx on the sidebar's
// .brand-mark tile in the dark theme's colors, to the 256x256 PNG that Discord alerts show as
// their avatar and thumbnail. It writes the SVG it rendered beside the PNG; the Rust test
// `the_logo_is_the_brand_mark` fails when IconMark changes without a new render. Run it from
// anywhere in the repository:
//
//   bun crates/mirrorwatch/web/scripts/render-logo.tsx
//
// resvg-js is installed into a temporary directory, so it isn't a dependency of the web UI.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { IconMark } from "../src/components/icons";

const RESVG = "@resvg/resvg-js@2.6.2";
const SIZE = 256;
// The tile as .brand-mark draws it: 26 px with a 7 px radius and a 1 px border, the mark 15 px.
const TILE = 26;
const RADIUS = 7;
const MARK = 15;

const web = join(import.meta.dir, "..");
const out = join(web, "..", "..", "mirrorwatch_core", "assets");

/** A custom property of the dark theme, from styles/app.css. */
function darkToken(css: string, name: string) {
    const block = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const value = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{3,8})\\s*;`).exec(block)?.[1];
    if (!value) throw new Error(`app.css has no ${name} in its dark theme`);
    return value;
}

const css = readFileSync(join(web, "src", "styles", "app.css"), "utf8");
const tile = darkToken(css, "--raised-2");
const border = darkToken(css, "--border-strong");
const text = darkToken(css, "--text");
const offset = (TILE - MARK) / 2;
const mark = renderToStaticMarkup(<IconMark size={MARK} x={offset} y={offset} stroke={text} />);
const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${TILE} ${TILE}">` +
    `<rect x="0.5" y="0.5" width="${TILE - 1}" height="${TILE - 1}" rx="${RADIUS - 0.5}" fill="${tile}" stroke="${border}" stroke-width="1"/>` +
    `${mark}</svg>\n`;

const tmp = mkdtempSync(join(tmpdir(), "mirrorwatch-logo-"));
try {
    writeFileSync(join(tmp, "package.json"), '{"private":true}\n');
    const install = Bun.spawnSync(["bun", "add", "--exact", RESVG], { cwd: tmp, stderr: "pipe" });
    if (install.exitCode !== 0) throw new Error(`bun add ${RESVG} failed:\n${install.stderr.toString()}`);
    const { Resvg } = await import(join(tmp, "node_modules", "@resvg", "resvg-js", "index.js"));
    const png: Uint8Array = new Resvg(svg, { fitTo: { mode: "width", value: SIZE } }).render().asPng();
    writeFileSync(join(out, "mirrorwatch.png"), png);
    writeFileSync(join(out, "mirrorwatch.svg"), svg);
    console.log(`wrote ${join(out, "mirrorwatch.png")} (${png.length} bytes) and mirrorwatch.svg`);
} finally {
    rmSync(tmp, { recursive: true, force: true });
}
