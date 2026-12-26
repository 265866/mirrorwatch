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

/**
 * Has the browser fetch the scripts that the first one imports along with it, where it would ask for
 * them only once it has read the first. The other pages' script comes along too, after everything else.
 */
function preloads(html: string, paths: string[]) {
    const entry = /<script type="module"[^>]* src="\/([^"]+)"/.exec(html)?.[1];
    const pages = paths.find((path) => path.endsWith(".js") && /\bexport\s*\{[^}]*\bWatchlistPage\b/.test(written(path)));
    if (!entry || !pages) throw new Error("the build has no first script, or none for the other pages");
    const importsOf = (path: string) => [...written(path).matchAll(/(?:^|[;\n])import(?:[^"'()]*?from)?\s*["']([^"']+)["']/g)].map(([, to]) => join(dist, String(to)));
    const first = new Set(importsOf(join(dist, entry)));
    const later = [pages, ...importsOf(pages)].filter((path) => !first.has(path) && path !== join(dist, entry));
    const link = (path: string, more = "") => `<link rel="modulepreload" crossorigin href="${path.slice(dist.length)}"${more}>`;
    return [...[...first].map((path) => link(path)), ...later.map((path) => link(path, ' fetchpriority="low"'))].join("");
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
        entrypoints: [join(web, "index.html")],
        root: web,
        splitting: true,
        define: { "process.env.NODE_ENV": '"production"' },
        naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
        external: ["*.css"],
    });
    const page = join(dist, "index.html");
    const styles = await buildStyles();
    const html = written(page);
    writeFileSync(page, html.replace("./src/styles/app.css", styles).replace("</head>", () => `${preloads(html, paths)}</head>`));
    if (!written(page).includes(`href="${styles}"`)) throw new Error("index.html doesn't link the stylesheet");
    writeFileSync(join(dist, "overview.html"), drawOverview(written(page)));
    pack(assets);
    pack(dist);
} finally {
    rmSync(temp, { recursive: true, force: true });
}
