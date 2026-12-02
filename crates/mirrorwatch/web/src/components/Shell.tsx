import { useEffect, useRef, useState, type ReactNode } from "react";
import { unseenCount, useAlerts } from "../lib/alertsStore";
import { formatWhen } from "../lib/format";
import { useOverview } from "../lib/overviewStore";
import { Link, navigate, useLocation } from "../lib/router";
import { setThemeChoice, useThemeChoice, type ThemeChoice } from "../lib/theme";
import { dismissToast, useToasts } from "../lib/toast";
import { useNow } from "../lib/useApi";
import { IconBell, IconList, IconMark, IconMonitor, IconMoon, IconOverview, IconRefresh, IconSettings, IconSun, IconX } from "./icons";
import { isShortcut, Segmented, StatusIcon } from "./ui";

const NAV = [
    { href: "/", label: "Overview", icon: IconOverview, match: (path: string) => path === "/" || path.startsWith("/items/") },
    { href: "/alerts", label: "Alerts", icon: IconBell, match: (path: string) => path === "/alerts" },
    { href: "/watchlist", label: "Watchlist", icon: IconList, match: (path: string) => path === "/watchlist" },
    { href: "/settings", label: "Settings", icon: IconSettings, match: (path: string) => path === "/settings" },
];

function NavLinks({ className }: { className: string }) {
    const { pathname } = useLocation();
    const alerts = useAlerts();
    const unseen = unseenCount(alerts.data, alerts.seen);
    return (
        <>
            {NAV.map((item) => {
                const active = item.match(pathname);
                // One count in the nav: new alerts. The Overview's headline already says what needs attention.
                const badge =
                    item.href === "/alerts" && unseen > 0 && !active ? (
                        <span className="nav-badge" aria-label={`${unseen} new since your last visit`}>
                            {unseen}
                        </span>
                    ) : null;
                return (
                    <Link key={item.href} href={item.href} className={className} aria-current={active ? "page" : undefined}>
                        <item.icon size={16} />
                        <span className="nav-label">{item.label}</span>
                        {badge}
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

export function ThemeSwitch() {
    const choice = useThemeChoice();
    return <Segmented label="Theme" value={choice} options={THEME_OPTIONS} onChange={setThemeChoice} />;
}

function Version() {
    const version = useOverview().data?.version;
    return version ? (
        <span className="sidebar-version" title={`mirrorwatch ${version}`}>
            v{version}
        </span>
    ) : (
        <span />
    );
}

function Toaster() {
    const toasts = useToasts();
    return (
        <div className="toasts" role="status" aria-live="polite">
            {toasts.map((toast) => (
                <div className="toast" key={toast.id}>
                    {toast.tone ? <StatusIcon tone={toast.tone} size={15} /> : null}
                    <span className="toast-message">
                        {toast.subject ? (
                            <>
                                {toast.subject.href ? (
                                    <Link className="toast-link" href={toast.subject.href}>
                                        {toast.subject.label}
                                    </Link>
                                ) : (
                                    <strong className="toast-subject">{toast.subject.label}</strong>
                                )}{" "}
                            </>
                        ) : null}
                        {toast.message}
                        {toast.action?.href ? (
                            <>
                                {" "}
                                <Link className="toast-link" href={toast.action.href}>
                                    {toast.action.label}
                                </Link>
                            </>
                        ) : null}
                    </span>
                    {toast.action?.run ? (
                        <button
                            type="button"
                            className="btn sm ghost toast-button"
                            onClick={() => {
                                toast.action?.run?.();
                                dismissToast(toast.id);
                            }}
                        >
                            {toast.action.label}
                        </button>
                    ) : null}
                    <button type="button" className="btn icon sm ghost" aria-label="Dismiss" onClick={() => dismissToast(toast.id)}>
                        <IconX size={13} />
                    </button>
                </div>
            ))}
        </div>
    );
}

/** After a client-side navigation, moves focus to the new page's heading, as a page load would reset it. */
function useFocusOnNavigate() {
    const { pathname } = useLocation();
    const first = useRef(true);
    useEffect(() => {
        if (first.current) {
            first.current = false;
            return;
        }
        let tries = 0;
        const timer = window.setInterval(() => {
            tries += 1;
            const heading = [...document.querySelectorAll<HTMLElement>(".strip h1, .page-head h1, #main h1")].find((element) => element.getClientRects().length > 0);
            if (heading || tries > 20) {
                window.clearInterval(timer);
                (heading ?? document.querySelector<HTMLElement>("#main"))?.focus({ preventScroll: true });
            }
        }, 50);
        return () => window.clearInterval(timer);
    }, [pathname]);
}

const SHORTCUTS: [string, string][] = [
    ["?", "Show these shortcuts"],
    ["/", "Filter items, branches or tags"],
    ["j / k", "Next / previous row"],
    ["Enter", "Open the focused row"],
    ["[ / ]", "Previous / next tab"],
    ["y", "Pin the code view to its commit"],
    ["g o", "Go to Overview"],
    ["g a", "Go to Alerts"],
    ["g w", "Go to Watchlist"],
    ["g s", "Go to Settings"],
];

/** Page-wide keys: `?` for the sheet, `/` for the page's filter, `j`/`k` through rows, `g` then a letter to go. */
function useShortcuts(openSheet: () => void) {
    useEffect(() => {
        let pendingG = 0;
        const onKey = (event: KeyboardEvent) => {
            if (!isShortcut(event) || document.querySelector("dialog[open]")) return;
            if (event.key === "?") {
                event.preventDefault();
                openSheet();
            } else if (event.key === "/") {
                const filter = document.querySelector<HTMLElement>("[data-filter]");
                if (filter) {
                    event.preventDefault();
                    filter.click();
                    filter.focus();
                }
            } else if (event.key === "j" || event.key === "k") {
                const rows = [...document.querySelectorAll<HTMLElement>("[data-row]")];
                if (rows.length === 0) return;
                event.preventDefault();
                const current = rows.findIndex((row) => row === document.activeElement || row.contains(document.activeElement));
                const next = current === -1 ? 0 : Math.max(0, Math.min(rows.length - 1, current + (event.key === "j" ? 1 : -1)));
                rows[next]?.focus();
                rows[next]?.scrollIntoView({ block: "nearest" });
            } else if (event.key === "g") {
                pendingG = Date.now();
            } else if (Date.now() - pendingG < 1200) {
                const target = { o: "/", a: "/alerts", w: "/watchlist", s: "/settings" }[event.key];
                pendingG = 0;
                if (target) navigate(target);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [openSheet]);
}

function ShortcutSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const dialog = ref.current;
        if (!dialog) return;
        if (open && !dialog.open) dialog.showModal();
        if (!open && dialog.open) dialog.close();
    }, [open]);
    return (
        <dialog
            ref={ref}
            className="dialog shortcuts"
            aria-labelledby="shortcuts-title"
            onClose={onClose}
            onClick={(event) => {
                if (event.target === ref.current) onClose();
            }}
        >
            <h2 id="shortcuts-title">Keyboard shortcuts</h2>
            <dl className="shortcut-list">
                {SHORTCUTS.map(([keys, label]) => (
                    <div key={keys}>
                        <dt>
                            {keys.split(" ").map((key, index) => (key === "/" && keys !== "/" ? <span key={index}> / </span> : <kbd key={index}>{key}</kbd>))}
                        </dt>
                        <dd>{label}</dd>
                    </div>
                ))}
            </dl>
            <div className="dialog-actions">
                <button type="button" className="btn" onClick={onClose} autoFocus>
                    Close
                </button>
            </div>
        </dialog>
    );
}

export function Shell({ children }: { children: ReactNode }) {
    const [sheet, setSheet] = useState(false);
    const openSheet = useRef(() => setSheet(true)).current;
    useFocusOnNavigate();
    useShortcuts(openSheet);
    useAlerts();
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
                    <button type="button" className="link-button" onClick={openSheet} title="Keyboard shortcuts">
                        <kbd>?</kbd>
                    </button>
                    <ThemeSwitch />
                </div>
            </aside>
            <div className="main">{children}</div>
            <nav className="bottom-nav" aria-label="Main">
                <NavLinks className="bottom-item" />
            </nav>
            <Toaster />
            <ShortcutSheet open={sheet} onClose={() => setSheet(false)} />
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
    /** Buttons in the top bar, before Refresh, such as Run pass on a phone. */
    actions?: ReactNode;
    /** A headline block above the body. */
    head?: ReactNode;
    /** Caps the page's width: "narrow" for forms, "medium" for a single list. */
    width?: "narrow" | "medium";
    /** On a phone, shown in the top bar in place of the breadcrumbs, such as an item's name and status. */
    bar?: ReactNode;
    children: ReactNode;
}

export function Page({ title, crumbs = [], updatedAt, refreshing, onRefresh, actions, head, width, bar, children }: PageProps) {
    useEffect(() => {
        document.title = title === "Overview" ? "mirrorwatch" : `${title} · mirrorwatch`;
    }, [title]);
    return (
        <div className={width ? `page ${width}` : "page"}>
            <header className="strip">
                <Link href="/" className="strip-mark phone-only" aria-label="Overview">
                    <IconMark size={14} />
                </Link>
                {bar ? <div className="strip-bar phone-only">{bar}</div> : null}
                <nav className={bar ? "crumbs hide-phone" : "crumbs"} aria-label="Breadcrumb">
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
                    {actions}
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
                </div>
            </header>
            {head ? <div className="page-head">{head}</div> : null}
            <main className="page-body" id="main" tabIndex={-1}>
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
