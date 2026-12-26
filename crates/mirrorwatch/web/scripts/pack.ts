// Puts Brotli and gzip copies beside the built scripts and stylesheets, for the server to send.
// They go once into dist/ here rather than into every answer.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

const assets = join(import.meta.dir, "../dist/assets");
for (const name of readdirSync(assets).filter((name) => /\.(?:js|css|svg)$/.test(name))) {
    const file = join(assets, name);
    const content = readFileSync(file);
    writeFileSync(`${file}.br`, brotliCompressSync(content));
    writeFileSync(`${file}.gz`, gzipSync(content, { level: 9 }));
}
