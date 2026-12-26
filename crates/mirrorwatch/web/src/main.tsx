import { PergolaProvider } from "pergola";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { preloadDiff } from "./components/LazyDiff";
import { Shell } from "./components/Shell";
import { Link } from "./lib/router";
import { THEME } from "./lib/theme";
import { FORMAT } from "./lib/times";
import { loadPages, Routes } from "./routes";

const root = document.querySelector("#app");
if (root === null) throw new Error("index.html has no #app element");
createRoot(root).render(
    <StrictMode>
        <PergolaProvider link={Link} theme={THEME} {...FORMAT}>
            <Shell>
                <Routes />
            </Shell>
        </PergolaProvider>
    </StrictMode>,
);
// A page that can't load says so when it is opened.
loadPages().catch(() => undefined);
preloadDiff();
