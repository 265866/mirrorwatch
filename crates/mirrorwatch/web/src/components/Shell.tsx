import { AppShell, ConfirmHost, IconBell, IconButton, IconKeyboard, IconLayout, IconList, IconSettings, type NavItem, Page as PergolaPage, RouteFocus, type Shortcut, ShortcutSheet, ToastHost, useShortcuts } from "pergola";
import { useState, type ReactNode } from "react";
import { unseenCount, useAlerts } from "../lib/alertsStore";
import { useOverview } from "../lib/overviewStore";
import { navigate, useLocation } from "../lib/router";
import { IconMark } from "./icons";

/** The links that `j` and `k` step through: a row's own link in a table or a list, and the app's rows. */
const ROWS = "#pg-main :is(.pg-table-link, .pg-row-title.pg-cover, [data-row])";

function stepRow(step: 1 | -1) {
    const rows = [...document.querySelectorAll<HTMLElement>(ROWS)].filter((row) => row.getClientRects().length > 0);
    const current = rows.indexOf(document.activeElement as HTMLElement);
    const next = rows[current === -1 ? 0 : Math.max(0, Math.min(rows.length - 1, current + step))];
    if (!next) return false;
    next.focus();
    next.scrollIntoView({ block: "nearest" });
    return true;
}

const go = (keys: string, label: string, href: string): Shortcut => ({ keys, label, run: () => navigate(href) });

const SHORTCUTS: Shortcut[] = [
    { keys: ["j"], label: "Next row", run: () => stepRow(1) },
    { keys: ["k"], label: "Previous row", run: () => stepRow(-1) },
    go("g o", "Go to Overview", "/"),
    go("g a", "Go to Alerts", "/alerts"),
    go("g w", "Go to Watchlist", "/watchlist"),
    go("g s", "Go to Settings", "/settings"),
];

/** Every key there is, also those that only some pages have. */
const SHEET = [
    { keys: "?", label: "Show these shortcuts" },
    { keys: "/", label: "Filter items, branches or tags" },
    { keys: ["j", "k"], label: "Next or previous row" },
    { keys: "Enter", label: "Open the focused row" },
    { keys: ["[", "]"], label: "Previous or next tab" },
    { keys: "y", label: "Pin the code view to its commit" },
    ...SHORTCUTS.slice(2).map(({ keys, label }) => ({ keys, label })),
];

export function Shell({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    const alerts = useAlerts();
    const version = useOverview().data?.version;
    const [sheet, setSheet] = useState(false);
    useShortcuts([{ keys: "?", label: "Show these shortcuts", run: () => setSheet(true) }, ...SHORTCUTS]);
    // One count in the navigation: new alerts. The Overview's headline already says what needs attention.
    const unseen = pathname === "/alerts" ? 0 : unseenCount(alerts.data, alerts.seen);
    const nav: NavItem[] = [
        { label: "Overview", href: "/", icon: <IconLayout />, matches: ["/items"] },
        { label: "Alerts", href: "/alerts", icon: <IconBell />, badge: { kind: "count", count: unseen, label: `${unseen} new since your last visit`, tone: "danger" } },
        { label: "Watchlist", href: "/watchlist", icon: <IconList /> },
        { label: "Settings", href: "/settings", icon: <IconSettings /> },
    ];
    return (
        <AppShell
            brand={{ name: "mirrorwatch", mark: <IconMark size={14} /> }}
            nav={nav}
            currentPath={pathname}
            collapsedKey="mirrorwatch.sidebar"
            version={version && `v${version}`}
            sidebarFooter={<IconButton size="sm" label="Keyboard shortcuts" icon={<IconKeyboard />} data-tip="Keyboard shortcuts" onClick={() => setSheet(true)} />}
            overlays={
                <>
                    {/* The router restores the scroll position itself. */}
                    <RouteFocus path={pathname} scroll={false} />
                    <ToastHost max={2} />
                    <ConfirmHost />
                    <ShortcutSheet open={sheet} onClose={() => setSheet(false)} shortcuts={SHEET} />
                </>
            }
        >
            {children}
        </AppShell>
    );
}

export interface Crumb {
    href: string;
    label: string;
}

/** The pages that haven't moved to Pergola's `Page` yet. */
export function Page({ title, crumbs, updatedAt, refreshing, onRefresh, actions, head, children }: { title: string; crumbs?: Crumb[]; updatedAt?: number | null; refreshing?: boolean; onRefresh?: () => void; actions?: ReactNode; head?: ReactNode; bar?: ReactNode; children: ReactNode }) {
    return (
        <PergolaPage title={title} crumbs={crumbs} updatedAt={updatedAt} refreshing={refreshing} onRefresh={onRefresh} stripEnd={actions} headline={head ?? <></>} documentTitle={title === "Overview" ? "mirrorwatch" : undefined}>
            {children}
        </PergolaPage>
    );
}
