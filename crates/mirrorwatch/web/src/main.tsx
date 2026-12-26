import { startTransition } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { App } from "./App";
import { preloadDiff } from "./components/LazyDiff";
import { loadPages } from "./routes";

const root = document.querySelector("#app");
if (root === null) throw new Error("index.html has no #app element");
// The build has drawn the Overview into its page. Other addresses start empty. React takes the drawing over in short
// turns, so the page answers to a finger or a key between them.
if (root.firstChild) startTransition(() => void hydrateRoot(root, <App />));
else createRoot(root).render(<App />);
// index.html offers Reload when this is missing once the page has loaded.
document.documentElement.dataset.started = "";
// A page that can't load says so when it is opened.
loadPages().catch(() => undefined);
preloadDiff();
