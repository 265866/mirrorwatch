// `bun run build`: builds the UI into dist/, with everything but index.html in assets/ under names
// that carry a hash of the content, since browsers keep assets/ for a year.
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pack } from "./pack";

const web = resolve(import.meta.dir, "..");
const dist = join(web, "dist");
const assets = join(dist, "assets");
const temp = mkdtempSync(join(tmpdir(), "mirrorwatch-web-"));

/** Pergola's stylesheet with only the parts the app uses. */
function trimmedStyles() {
    const file = join(temp, "pergola.css");
    const done = Bun.spawnSync(["bun", join(web, "node_modules/pergola/css-cli.ts"), join(web, "src"), "--out", file], { stderr: "inherit" });
    if (done.exitCode !== 0) throw new Error("pergola-css failed");
    return file;
}

try {
    rmSync(dist, { recursive: true, force: true });
    const styles = trimmedStyles();
    const fonts = new Map<string, string>();
    const built = await Bun.build({
        entrypoints: [join(web, "index.html")],
        root: web,
        outdir: dist,
        minify: true,
        splitting: true,
        publicPath: "/",
        define: { "process.env.NODE_ENV": '"production"' },
        naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
        plugins: [
            {
                name: "pergola",
                setup(build) {
                    build.onResolve({ filter: /^pergola\/styles\.css$/ }, () => ({ path: styles }));
                    // Bun writes a font into the stylesheet, which then holds back the first paint. As
                    // a file it comes after, and only the pages that need its letters ask for it.
                    build.onResolve({ filter: /\.woff2$/ }, ({ path, importer }) => {
                        const file = resolve(importer, "..", path);
                        const name = `${basename(path, ".woff2")}-${Bun.hash(readFileSync(file)).toString(36)}.woff2`;
                        fonts.set(name, file);
                        return { path: `/assets/${name}`, external: true };
                    });
                },
            },
        ],
    });
    for (const log of built.logs) console.log(log);
    for (const [name, file] of fonts) copyFileSync(file, join(assets, name));
    pack(assets);
    for (const { path, size } of built.outputs) if (/index-[^/]*\.(?:css|js)$|Diff-/.test(path) && size > 60_000) console.log(`${path.slice(dist.length + 1)}  ${(size / 1000).toFixed(1)} kB`);
} finally {
    rmSync(temp, { recursive: true, force: true });
}
