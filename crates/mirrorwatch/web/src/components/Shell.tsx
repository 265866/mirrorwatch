import { useEffect, type ReactNode } from "react";
import { formatWhen } from "../lib/format";
import { useOverview } from "../lib/overviewStore";
import { Link, useLocation } from "../lib/router";
import { itemStatus } from "../lib/status";
import { setThemeChoice, useThemeChoice, type ThemeChoice } from "../lib/theme";
import { dismissToast, useToasts } from "../lib/toast";
import { useNow } from "../lib/useApi";
import { IconBell, IconList, IconMark, IconMonitor, IconMoon, IconOverview, IconRefresh, IconSun, IconX } from "./icons";
import { Segmented, StatusIcon } from "./ui";

const NAV = [
    { href: "/", label: "Overview", icon: IconOverview, match: (path: string) => path === "/" || path.startsWith("/items/") },
    { href: "/alerts", label: "Alerts", icon: IconBell, match: (path: string) => path === "/alerts" },
    { href: "/watchlist", label: "Watchlist", icon: IconList, match: (path: string) => path === "/watchlist" },
];

function useAttentionCount() {
    const overview = useOverview();
    return overview.data?.items.filter((item) => itemStatus(item).attention).length ?? 0;
}

function NavLinks({ className }: { className: string }) {
    const { pathname } = useLocation();
    const attention = useAttentionCount();
    return (
        <>
            {NAV.map((item) => {
                const active = item.match(pathname);
                return (
                    <Link key={item.href} href={item.href} className={className} aria-current={active ? "page" : undefined}>
                        <item.icon size={16} />
                        <span className="nav-label">{item.label}</span>
                        {item.href === "/" && attention > 0 ? (
                            <span className="nav-badge" aria-label={`${attention} need attention`}>
                                {attention}
                            </span>
                        ) : null}
                    </Link>
                );
            })}
        </>
    );
}

const THEME_OPTIONS: { value: ThemeChoice; label: ReactNode; title: string }[] = [
    { value: "system", label: <IconMonitor size={14} />, title: "System theme" },
    { value: "dark", label: <IconMoon size={14} />, title: "Dark theme" },
    { value: "light", label: <IconSun size={14} />, title: "Light theme" },
];

function ThemeSwitch() {
    const choice = useThemeChoice();
    return <Segmented label="Theme" size="sm" value={choice} options={THEME_OPTIONS} onChange={setThemeChoice} />;
}

/** The phone has no sidebar, so one button steps through the three themes. */
function ThemeCycle() {
    const choice = useThemeChoice();
    const index = THEME_OPTIONS.findIndex((option) => option.value === choice);
    const current = THEME_OPTIONS[index] ?? THEME_OPTIONS[0];
    const next = THEME_OPTIONS[(index + 1) % THEME_OPTIONS.length] ?? THEME_OPTIONS[0];
    if (!current || !next) return null;
    return (
        <button
            type="button"
            className="btn icon ghost phone-only"
            title={`${current.title}; switch to ${next.title.toLowerCase()}`}
            aria-label={`${current.title}; switch to ${next.title.toLowerCase()}`}
            onClick={() => setThemeChoice(next.value)}
        >
            {current.label}
        </button>
    );
}

function Version() {
    const version = useOverview().data?.version;
    return version ? <span className="sidebar-version">mirrorwatch {version}</span> : <span />;
}

function Toaster() {
    const toasts = useToasts();
    return (
        <div className="toasts" role="status" aria-live="polite">
            {toasts.map((toast) => (
                <div className="toast" key={toast.id}>
                    {toast.tone ? <StatusIcon tone={toast.tone} size={15} /> : null}
                    <span className="toast-message">{toast.message}</span>
                    {toast.action ? (
                        <Link className="toast-action" href={toast.action.href}>
                            {toast.action.label}
                        </Link>
                    ) : null}
                    <button type="button" className="btn icon sm ghost" aria-label="Dismiss" onClick={() => dismissToast(toast.id)}>
                        <IconX size={13} />
                    </button>
                </div>
            ))}
        </div>
    );
}

export function Shell({ children }: { children: ReactNode }) {
    return (
        <div className="app">
            <a className="skip-link" href="#main">
                Skip to content
            </a>
            <aside className="sidebar">
                <Link href="/" className="brand">
                    <span className="brand-mark">
                        <IconMark size={15} />
                    </span>
                    <span className="brand-name">mirrorwatch</span>
                </Link>
                <nav className="nav" aria-label="Main">
                    <NavLinks className="nav-item" />
                </nav>
                <div className="sidebar-foot">
                    <Version />
                    <ThemeSwitch />
                </div>
            </aside>
            <div className="main">{children}</div>
            <nav className="bottom-nav" aria-label="Main">
                <NavLinks className="bottom-item" />
            </nav>
            <Toaster />
        </div>
    );
}

export interface Crumb {
    href: string;
    label: string;
}

interface PageProps {
    /** The window title and the last crumb. */
    title: string;
    crumbs?: Crumb[];
    updatedAt?: number | null;
    refreshing?: boolean;
    onRefresh?: () => void;
    /** A headline block above the body. */
    head?: ReactNode;
    /** The "needs you" column: at the right from 1200px, under the head in narrower windows. */
    rail?: ReactNode;
    children: ReactNode;
}

export function Page({ title, crumbs = [], updatedAt, refreshing, onRefresh, head, rail, children }: PageProps) {
    useEffect(() => {
        document.title = title === "Overview" ? "mirrorwatch" : `${title} · mirrorwatch`;
    }, [title]);
    return (
        <div className={rail ? "page has-rail" : "page"}>
            <header className="strip">
                <Link href="/" className="strip-mark phone-only" aria-label="Overview">
                    <IconMark size={14} />
                </Link>
                <nav className="crumbs" aria-label="Breadcrumb">
                    {crumbs.map((crumb) => (
                        <span key={crumb.href} className="crumb">
                            <Link href={crumb.href}>{crumb.label}</Link>
                            <span className="crumb-sep" aria-hidden="true">
                                /
                            </span>
                        </span>
                    ))}
                    <span className="crumb current" aria-current="page">
                        {title}
                    </span>
                </nav>
                <div className="strip-end">
                    {updatedAt ? <UpdatedAgo at={updatedAt} /> : null}
                    {onRefresh ? (
                        <button
                            type="button"
                            className={refreshing ? "btn icon ghost spinning" : "btn icon ghost"}
                            aria-label="Refresh"
                            title="Refresh"
                            onClick={onRefresh}
                        >
                            <IconRefresh size={14} />
                        </button>
                    ) : null}
                    <ThemeCycle />
                </div>
            </header>
            {head ? <div className="page-head">{head}</div> : null}
            {rail ? (
                <aside className="rail" aria-label="Needs attention and status">
                    {rail}
                </aside>
            ) : null}
            <main className="page-body" id="main">
                {children}
            </main>
        </div>
    );
}

function UpdatedAgo({ at }: { at: number }) {
    const now = useNow();
    // The clock ticks once a second, so a read that just finished can be newer than `now`.
    return <span className="stamp">updated {formatWhen(new Date(at).toISOString(), Math.max(now, at))}</span>;
}
