import { PergolaProvider } from "pergola";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { Kind } from "./api/types";
import { preloadDiff } from "./components/LazyDiff";
import { Shell } from "./components/Shell";
import { Link, useLocation } from "./lib/router";
import { THEME } from "./lib/theme";
import { FORMAT } from "./lib/times";
import { AlertsPage } from "./pages/Alerts";
import { ItemPage } from "./pages/Item";
import { NotFoundPage } from "./pages/NotFound";
import { OverviewPage } from "./pages/Overview";
import { SettingsPage } from "./pages/Settings";
import { WatchlistPage } from "./pages/Watchlist";

function isKind(value: string | undefined): value is Kind {
    return value === "github" || value === "huggingface";
}

/** The path's segments, or null when one holds a malformed escape such as `%E0`. */
function decodePath(pathname: string): string[] | null {
    try {
        return pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
        return null;
    }
}

function Routes() {
    const { pathname } = useLocation();
    if (pathname === "/") return <OverviewPage />;
    if (pathname === "/alerts") return <AlertsPage />;
    if (pathname === "/watchlist") return <WatchlistPage />;
    if (pathname === "/settings") return <SettingsPage />;
    const parts = decodePath(pathname);
    if (parts === null) return <NotFoundPage />;
    const [section, kind, owner, name, ...rest] = parts;
    if (section === "items" && isKind(kind) && owner && name) {
        const full = `${owner}/${name}`;
        return <ItemPage key={`${kind}:${full}`} kind={kind} name={full} rest={rest} />;
    }
    return <NotFoundPage />;
}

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
preloadDiff();
