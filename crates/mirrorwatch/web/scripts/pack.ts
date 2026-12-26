// Puts Brotli and gzip copies beside the built pages, scripts and stylesheets, for the server to send.
// They go once into dist/ here rather than into every answer.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

/** Copies each page, script and stylesheet in `folder`, leaving out a copy that is no smaller. */
export function pack(folder: string) {
    for (const name of readdirSync(folder).filter((name) => /\.(?:html|js|css|svg)$/.test(name))) {
        const file = join(folder, name);
        const content = readFileSync(file);
        for (const [suffix, copy] of [
            [".br", brotliCompressSync(content)],
            [".gz", gzipSync(content, { level: 9 })],
        ] as const)
            if (copy.length < content.length) writeFileSync(file + suffix, copy);
    }
}
