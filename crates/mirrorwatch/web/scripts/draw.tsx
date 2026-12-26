// Prints the app's element with the Overview drawn into it as it looks before its data comes, for
// scripts/build.ts. It has a process of its own because the router needs an address, and the stand-in
// for a browser that gives it one also replaces what the build uses, such as fetch.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
const { renderToString } = await import("react-dom/server");
const { App } = await import("../src/App");
const { SIDEBAR_KEY } = await import("../src/components/Shell");

// It is drawn with the sidebar unfolded, so a browser that keeps it folded drops the drawing.
const dropIfFolded = `try{if(localStorage.getItem("${SIDEBAR_KEY}")==="true")document.getElementById("app").replaceChildren()}catch{}`;
process.stdout.write(`<div id="app">${renderToString(<App />)}</div><script>${dropIfFolded}</script>`);
