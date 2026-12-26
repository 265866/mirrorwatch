// Prints the app's element with the Overview drawn into it as it looks before its data comes, for
// scripts/build.ts. It has a process of its own because the router needs an address, and the stand-in
// for a browser that gives it one also replaces what the build uses, such as fetch.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
const { drawPage } = await import("pergola/page");
const { App } = await import("../src/App");
const { SIDEBAR_KEY } = await import("../src/components/Shell");

// index.html has a title, scripts and a message of its own, so only the body is taken. A script in it folds the
// sidebar before the first paint where the reader left it folded.
const { parts } = await drawPage({ app: <App />, title: "", scripts: [], rootId: "app", sidebarKey: SIDEBAR_KEY });
process.stdout.write(parts.body);
