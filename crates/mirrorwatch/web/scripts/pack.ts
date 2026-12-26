// Puts Brotli and gzip copies beside the built scripts and stylesheets, for the server to send.
// They go once into dist/ here rather than into every answer.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

/** Copies each script and stylesheet in `assets`, leaving out a copy that is no smaller. */
export function pack(assets: string) {
    for (const name of readdirSync(assets).filter((name) => /\.(?:js|css|svg)$/.test(name))) {
        const file = join(assets, name);
        const content = readFileSync(file);
        for (const [suffix, copy] of [
            [".br", brotliCompressSync(content)],
            [".gz", gzipSync(content, { level: 9 })],
        ] as const)
            if (copy.length < content.length) writeFileSync(file + suffix, copy);
    }
}

if (import.meta.main) pack(join(import.meta.dir, "../dist/assets"));
