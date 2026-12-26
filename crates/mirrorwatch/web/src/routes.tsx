import { Skeleton } from "pergola";
import { use, Suspense } from "react";
import type { Kind } from "./api/types";
import { asMissingScript, ReloadBoundary } from "./components/ReloadBoundary";
import { useLocation } from "./lib/router";
import { OverviewPage } from "./pages/Overview";

type Pages = typeof import("./pages");

// Once here, the pages draw at once: React holds a suspended tree back for about 300 ms.
let loaded: Pages | null = null;
let loading: Promise<Pages> | null = null;

/** Loads every page but the Overview. The build has the browser fetch the script along with the first one. */
export function loadPages(): Promise<Pages> {
    loading ??= import("./pages").then(
        (pages) => {
            loaded = pages;
            return pages;
        },
        (error: unknown) => {
            throw asMissingScript(error, "the pages didn't load");
        },
    );
    return loading;
}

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

/** The page the address names. */
export function Routes() {
    const { pathname } = useLocation();
    if (pathname === "/") return <OverviewPage />;
    return (
        <ReloadBoundary page={pathname}>
            <Suspense
                fallback={
                    <div className="padded" aria-busy="true">
                        <Skeleton lines={6} />
                    </div>
                }
            >
                <OtherPage pathname={pathname} />
            </Suspense>
        </ReloadBoundary>
    );
}

function OtherPage({ pathname }: { pathname: string }) {
    const { AlertsPage, ItemPage, NotFoundPage, SettingsPage, WatchlistPage } = loaded ?? use(loadPages());
    if (pathname === "/alerts") return <AlertsPage />;
    if (pathname === "/watchlist") return <WatchlistPage />;
    if (pathname === "/settings") return <SettingsPage />;
    const [section, kind, owner, name, ...rest] = decodePath(pathname) ?? [];
    if (section === "items" && isKind(kind) && owner && name) {
        const full = `${owner}/${name}`;
        return <ItemPage key={`${kind}:${full}`} kind={kind} name={full} rest={rest} />;
    }
    return <NotFoundPage />;
}
