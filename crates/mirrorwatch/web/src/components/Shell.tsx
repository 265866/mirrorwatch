import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { formatAgo } from "../lib/format";
import { useOverview } from "../lib/overviewStore";
import { Link, useLocation } from "../lib/router";
import { itemStatus } from "../lib/status";
import { useNow } from "../lib/useApi";
import { IconBell, IconList, IconMark, IconMenu, IconOverview, IconRefresh } from "./icons";

const DrawerContext = createContext<() => void>(() => {});

const NAV = [
    { href: "/", label: "Overview", icon: IconOverview, match: (path: string) => path === "/" || path.startsWith("/items/") },
    { href: "/alerts", label: "Alerts", icon: IconBell, match: (path: string) => path === "/alerts" },
    { href: "/watchlist", label: "Watchlist", icon: IconList, match: (path: string) => path === "/watchlist" },
];

export function Shell({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    const [drawerOpen, setDrawerOpen] = useState(false);
    const overview = useOverview();
    const attention = overview.data?.items.filter((item) => itemStatus(item).attention).length ?? 0;

    useEffect(() => setDrawerOpen(false), [pathname]);
    useEffect(() => {
        if (!drawerOpen) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") setDrawerOpen(false);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [drawerOpen]);

    return (
        <div className={drawerOpen ? "app-shell drawer-open" : "app-shell"}>
            <nav className="sidebar" aria-label="Main">
                <Link href="/" className="sidebar-brand">
                    <span className="sidebar-mark">
                        <IconMark size={18} />
                    </span>
                    <span className="sidebar-title">mirrorwatch</span>
                </Link>
                <div className="nav-group">
                    {NAV.map((item) => {
                        const active = item.match(pathname);
                        return (
                            <Link
                                key={item.href}
                                href={item.href}
                                className={active ? "nav-item active" : "nav-item"}
                                aria-current={active ? "page" : undefined}
                            >
                                <item.icon />
                                <span>{item.label}</span>
                                {item.href === "/" && attention > 0 ? (
                                    <span className="nav-badge danger" aria-label={`${attention} need attention`}>
                                        {attention}
                                    </span>
                                ) : null}
                            </Link>
                        );
                    })}
                </div>
            </nav>
            <button
                type="button"
                className="sidebar-backdrop"
                aria-label="Close menu"
                tabIndex={-1}
                onClick={() => setDrawerOpen(false)}
            />
            <div className="content">
                <DrawerContext.Provider value={() => setDrawerOpen(true)}>{children}</DrawerContext.Provider>
            </div>
        </div>
    );
}

export interface Crumb {
    href: string;
    label: string;
}

interface PageProps {
    title: string;
    /** Links before the title, such as Overview before an item. */
    crumbs?: Crumb[];
    updatedAt?: number | null;
    refreshing?: boolean;
    onRefresh?: () => void;
    /** The rail beside the page from 1192px up, and above it in narrower windows. */
    aside?: ReactNode;
    children: ReactNode;
}

export function Page({ title, crumbs = [], updatedAt, refreshing, onRefresh, aside, children }: PageProps) {
    const openDrawer = useContext(DrawerContext);
    useEffect(() => {
        document.title = title === "Overview" ? "mirrorwatch" : `${title} · mirrorwatch`;
    }, [title]);
    return (
        <div className={aside ? "page has-aside" : "page"}>
            <header className="page-header">
                <button type="button" className="menu-button" aria-label="Open menu" onClick={openDrawer}>
                    <IconMenu size={20} />
                </button>
                <div className="page-title">
                    {crumbs.map((crumb) => (
                        <span key={crumb.href} className="crumb">
                            <Link href={crumb.href}>{crumb.label}</Link>
                            <span className="sep"> / </span>
                        </span>
                    ))}
                    <h1 className="current">{title}</h1>
                </div>
                <div className="page-header-end">
                    {updatedAt ? <UpdatedAgo at={updatedAt} /> : null}
                    {onRefresh ? (
                        <button
                            type="button"
                            className={refreshing ? "icon-button spinning" : "icon-button"}
                            aria-label="Refresh"
                            title="Refresh"
                            onClick={onRefresh}
                        >
                            <IconRefresh size={14} />
                        </button>
                    ) : null}
                </div>
            </header>
            {aside ? (
                <aside className="page-aside" aria-label={`${title} summary`}>
                    {aside}
                </aside>
            ) : null}
            <main className="page-main">{children}</main>
        </div>
    );
}

function UpdatedAgo({ at }: { at: number }) {
    const now = useNow();
    // The clock ticks once a second, so a read that just finished can be newer than `now`.
    return <span className="stamp">updated {formatAgo(new Date(at).toISOString(), Math.max(now, at))}</span>;
}
