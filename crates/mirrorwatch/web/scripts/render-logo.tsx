#!/usr/bin/env bun
// Renders the dashboard's brand mark, IconMark from src/components/icons.tsx, on a dark tile to the 256x256 PNG that Discord alerts show as
// their avatar and thumbnail. It writes the SVG it rendered beside the PNG; the Rust test
// `the_logo_is_the_brand_mark` fails when IconMark changes without a new render. Run it from
// anywhere in the repository:
//
//   bun crates/mirrorwatch/web/scripts/render-logo.tsx
//
// resvg-js is installed into a temporary directory, so it isn't a dependency of the web UI.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { IconMark } from "../src/components/icons";

const RESVG = "@resvg/resvg-js@2.6.2";
const SIZE = 256;
// 26 px with a 7 px radius and a 1 px border, the mark 15 px.
const TILE = 26;
const RADIUS = 7;
const MARK = 15;
const FILL = "#171717";
const BORDER = "#2e2e2e";
const STROKE = "#ededed";

const web = join(import.meta.dir, "..");
const out = join(web, "..", "..", "mirrorwatch_core", "assets");

const offset = (TILE - MARK) / 2;
const mark = renderToStaticMarkup(<IconMark size={MARK} x={offset} y={offset} stroke={STROKE} />);
const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${TILE} ${TILE}">` +
    `<rect x="0.5" y="0.5" width="${TILE - 1}" height="${TILE - 1}" rx="${RADIUS - 0.5}" fill="${FILL}" stroke="${BORDER}" stroke-width="1"/>` +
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
