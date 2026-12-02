// `bun run dev`: serves the UI with hot reload and sends `/api` to a running mirrorwatch, which
// MIRRORWATCH_API names, such as http://127.0.0.1:8080.
import index from "./index.html";

const api = process.env.MIRRORWATCH_API;
if (!api) {
    console.error("error: set MIRRORWATCH_API to the service's address, such as http://127.0.0.1:8080");
    process.exit(1);
}
const upstream = new URL(api);

const server = Bun.serve({
    port: Number(process.env.PORT ?? 5173),
    hostname: "127.0.0.1",
    development: true,
    routes: {
        "/api/*": (request) => {
            const url = new URL(request.url);
            url.protocol = upstream.protocol;
            url.host = upstream.host;
            return fetch(new Request(url, request));
        },
        "/*": index,
    },
});
console.log(`mirrorwatch UI on ${server.url}, /api from ${upstream.origin}`);
