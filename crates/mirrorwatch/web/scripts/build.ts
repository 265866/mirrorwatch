// `bun run build`: builds the UI into dist/, with everything but the two pages in assets/ under names
// that carry a hash of the content, since browsers keep assets/ for a year.
import type { BunPlugin } from "bun";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pack } from "./pack";

const web = resolve(import.meta.dir, "..");
const dist = join(web, "dist");
const assets = join(dist, "assets");
const temp = mkdtempSync(join(tmpdir(), "mirrorwatch-web-"));

const hashOf = (content: string | Uint8Array) => Bun.hash(content).toString(36);
const written = (path: string) => readFileSync(path, "utf8");

async function run(options: Parameters<typeof Bun.build>[0]) {
    const built = await Bun.build({ outdir: dist, minify: true, publicPath: "/", ...options });
    for (const log of built.logs) console.log(log);
    return built.outputs.map(({ path }) => path);
}

/** Pergola's stylesheet with only the parts the app uses, and its fonts as files, which Bun would write into it. */
const pergola: BunPlugin = {
    name: "pergola",
    setup(build) {
        const styles = join(temp, "pergola.css");
        const trimmed = Bun.spawnSync(["bun", join(web, "node_modules/pergola/css-cli.ts"), join(web, "src"), "--out", styles], { stderr: "inherit" });
        if (trimmed.exitCode !== 0) throw new Error("pergola-css failed");
        build.onResolve({ filter: /^pergola\/styles\.css$/ }, () => ({ path: styles }));
        build.onResolve({ filter: /\.woff2$/ }, ({ path, importer }) => {
            const file = resolve(importer, "..", path);
            const name = `${basename(path, ".woff2")}-${hashOf(readFileSync(file))}.woff2`;
            copyFileSync(file, join(assets, name));
            return { path: `/assets/${name}`, external: true };
        });
    },
};

/**
 * Writes the stylesheet and returns its address. It is built apart from the page, for Bun as its
 * target: for a browser, Bun rewrites light-dark() and writes each :is() three times, for browsers
 * that Pergola doesn't support.
 */
async function buildStyles() {
    const [path = ""] = await run({ entrypoints: [join(web, "src/styles/app.css")], outdir: temp, target: "bun", plugins: [pergola] });
    const css = written(path);
    const name = `app-${hashOf(css)}.css`;
    writeFileSync(join(assets, name), css);
    return `/assets/${name}`;
}

/** A script and all that it imports from the start, each behind what it needs itself, so React is ahead of the rest. */
function inOrder(path: string, seen = new Set<string>()): string[] {
    seen.add(path);
    const imports = [...written(path).matchAll(/(?:^|[;\n])import(?:[^"'()]*?from)?\s*["']([^"']+)["']/g)].map(([, to]) => join(dist, String(to)));
    return [...imports.flatMap((to) => (seen.has(to) ? [] : inOrder(to, seen))), path];
}

/**
 * Gives each script that the first one imports a tag of its own ahead of it. The browser then fetches them along with
 * it, and runs one at a time, with room for a press in between. The other pages' script comes along too, after
 * everything else.
 */
function linkScripts(html: string, paths: string[]) {
    const [tag, entry] = /<script type="module"[^>]* src="\/([^"]+)"/.exec(html) ?? [];
    const pages = paths.find((path) => path.endsWith(".js") && /\bexport\s*\{[^}]*\bWatchlistPage\b/.test(written(path)));
    if (!tag || !entry || !pages) throw new Error("the build has no first script, or none for the other pages");
    const first = inOrder(join(dist, entry));
    const later = inOrder(pages).filter((path) => !first.includes(path));
    const address = (path: string) => path.slice(dist.length);
    return html
        .replace("</head>", () => `${later.map((path) => `<link rel="modulepreload" crossorigin href="${address(path)}" fetchpriority="low">`).join("")}</head>`)
        .replace(tag, () => `${first.slice(0, -1).map((path) => `<script type="module" crossorigin src="${address(path)}"></script>`).join("")}${tag}`);
}

/** The page with the Overview's frame already in it, so the first paint doesn't wait for the script. */
function drawOverview(html: string) {
    const drawn = Bun.spawnSync(["bun", join(import.meta.dir, "draw.tsx")], { env: { ...process.env, NODE_ENV: "production" }, stderr: "inherit" });
    const empty = '<div id="app"></div>';
    if (drawn.exitCode !== 0 || !html.includes(empty)) throw new Error("the Overview's page can't be drawn");
    return html.replace(empty, () => drawn.stdout.toString());
}

try {
    rmSync(dist, { recursive: true, force: true });
    const paths = await run({
        entrypoints: [join(web, "index.html"), join(web, "scripts/react.ts")],
        root: web,
        splitting: true,
        define: { "process.env.NODE_ENV": '"production"' },
        naming: { entry: "[dir]/[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
        external: ["*.css"],
    });
    const page = join(dist, "index.html");
    const styles = await buildStyles();
    writeFileSync(page, linkScripts(written(page), paths).replace("./src/styles/app.css", styles));
    // scripts/react.ts itself. Only the file that it shares with the page is of use.
    rmSync(join(dist, "scripts"), { recursive: true });
    if (!written(page).includes(`href="${styles}"`)) throw new Error("index.html doesn't link the stylesheet");
    writeFileSync(join(dist, "overview.html"), drawOverview(written(page)));
    pack(assets);
    pack(dist);
} finally {
    rmSync(temp, { recursive: true, force: true });
}
