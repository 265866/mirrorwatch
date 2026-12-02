import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Kind } from "../api/types";
import { copyText } from "../lib/clipboard";
import { formatFull, formatWhen, formatWhenApart } from "../lib/format";
import { Link, navigate } from "../lib/router";
import type { Tone } from "../lib/status";
import { toast } from "../lib/toast";
import { retryable, useNow } from "../lib/useApi";
import {
    IconAlertTriangle,
    IconBan,
    IconBox,
    IconCheck,
    IconCheckCircle,
    IconCircleAlert,
    IconCircleDashed,
    IconCopy,
    IconGithub,
    IconMore,
    IconXCircle,
    type IconComponent,
} from "./icons";

export function Skeleton({ width = "100%", height = 12, className }: { width?: string | number; height?: number; className?: string }) {
    return <span className={className ? `skeleton ${className}` : "skeleton"} style={{ width, height }} />;
}

const WIDTHS = ["42%", "31%", "56%", "38%", "47%", "27%", "51%"];
const CODE_WIDTHS = ["34%", "58%", "46%", null, "28%", "64%", "52%", "40%", null, "22%", "61%", "48%", "36%", null, "55%", "30%"];

/** Placeholder lines shaped like code: a line-number gutter and uneven bars at the code's 20 px line height. */
export function CodeSkeleton({ lines = 16 }: { lines?: number }) {
    return (
        <div className="code-skeleton" aria-hidden="true">
            {Array.from({ length: lines }, (_, index) => {
                const width = CODE_WIDTHS[index % CODE_WIDTHS.length];
                return (
                    <div className="code-skeleton-line" key={index}>
                        <span className="code-skeleton-number">{index + 1}</span>
                        {width ? <Skeleton width={width} height={10} /> : null}
                    </div>
                );
            })}
        </div>
    );
}

/** Placeholder rows shaped like a list's: a name and some meta at the right. */
export function SkeletonList({ rows = 5, meta = true }: { rows?: number; meta?: boolean }) {
    return (
        <div className="skeleton-list" aria-hidden="true">
            {Array.from({ length: rows }, (_, index) => (
                <div className="skeleton-row" key={index}>
                    <Skeleton width={14} height={14} />
                    <Skeleton width={WIDTHS[index % WIDTHS.length]} />
                    {meta ? <Skeleton width={56} className="end" /> : null}
                </div>
            ))}
        </div>
    );
}

/** A failed read in plain words. Retry shows only when retrying can help, so never for a 404. */
export function ErrorState({ message, status, onRetry }: { message: string; status?: number | null; onRetry?: () => void }) {
    return (
        <div className="error-state" role="alert">
            <IconCircleAlert size={15} />
            <span>{message}</span>
            {onRetry && retryable(status ?? null) ? (
                <button type="button" className="btn sm" onClick={onRetry}>
                    Retry
                </button>
            ) : null}
        </div>
    );
}

/** One short line, plus the one action that helps. */
export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
    return (
        <div className="empty">
            <span>{children}</span>
            {action}
        </div>
    );
}

const TONE_ICON: Record<Tone, IconComponent> = {
    ok: IconCheckCircle,
    warning: IconAlertTriangle,
    danger: IconBan,
    gone: IconXCircle,
    neutral: IconCircleDashed,
};

export function StatusIcon({ tone, size = 16 }: { tone: Tone; size?: number }) {
    const Icon = TONE_ICON[tone];
    return (
        <span className={`status-icon tone-${tone}`}>
            <Icon size={size} />
        </span>
    );
}

/**
 * An item's live status. A problem is a filled badge with a dot; "Up" and "Not checked" are quiet
 * text with a small dot, so only what needs the owner stands out.
 */
export function Pill({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
    if (tone === "ok" || tone === "neutral") {
        return (
            <span className={`status-quiet ${tone}`} title={title}>
                <span className={`status-dot small ${tone}`} aria-hidden="true" />
                {children}
            </span>
        );
    }
    return (
        <span className={`badge ${tone} dot`} title={title}>
            {children}
        </span>
    );
}

/** A short label in a tinted chip, such as "new", "latest" or "force-pushed". */
export function Badge({ children, tone = "neutral", title }: { children: ReactNode; tone?: Tone | "event"; title?: string }) {
    return (
        <span className={`badge ${tone}`} title={title}>
            {children}
        </span>
    );
}

/**
 * Facts in a row, such as "2 snapshots · 12 release files · 9 MB". The dots sit in the gaps and the
 * row clips its left edge, so a wrapped line never starts or ends with one.
 */
export function Meta({ children, className }: { children: ReactNode; className?: string }) {
    return <span className={className ? `meta ${className}` : "meta"}>{children}</span>;
}

export function KindIcon({ kind, size = 16 }: { kind: Kind; size?: number }) {
    const label = kind === "github" ? "GitHub" : "Hugging Face";
    const Icon = kind === "github" ? IconGithub : IconBox;
    return (
        <span className="kind-icon" role="img" aria-label={label} title={label}>
            <Icon size={size} />
        </span>
    );
}

/**
 * Labels for a list of moments, such as snapshots, revisions or alerts, in the one format while
 * every label differs. When two would read the same, every one adds the clock time ("17 h ago ·
 * 17:42"), with seconds when the minute matches too.
 */
export function useTimeLabels(times: string[]) {
    const now = useNow();
    const distinct = (labels: string[]) => new Set(labels).size === labels.length;
    const plain = distinct(times.map((at) => formatWhen(at, now)));
    const seconds = !plain && !distinct(times.map((at) => formatWhenApart(at, now, "minute"))) && distinct(times.map((at) => formatWhenApart(at, now, "second")));
    return {
        label: (at: string) => (plain ? formatWhen(at, now) : formatWhenApart(at, now, seconds ? "second" : "minute")),
        tooltip: (at: string) => formatFull(at),
    };
}

/** A time in the one format ("3 min ago", "3 d ago", or the date past a week), with the full timestamp on hover. */
export function When({ at, prefix }: { at: string; prefix?: string }) {
    const now = useNow();
    return (
        <time dateTime={at} title={formatFull(at)}>
            {prefix}
            {formatWhen(at, now)}
        </time>
    );
}

const URL_PATTERN = /(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)])/g;

/** Text with its URLs as links, such as a takedown's `Reason: dmca. Notice: https://…`. */
export function LinkedText({ text }: { text: string }) {
    const parts = text.split(URL_PATTERN);
    return (
        <>
            {parts.map((part, index) =>
                index % 2 === 1 ? (
                    <a key={index} className="link" href={part} target="_blank" rel="noreferrer noopener">
                        {part.replace(/^https?:\/\//, "")}
                    </a>
                ) : (
                    part
                ),
            )}
        </>
    );
}

/** An on/off switch with its label, in place of a native checkbox the theme can't style. */
export function Switch({ checked, onChange, label, form, ariaLabel }: { checked: boolean; onChange: (checked: boolean) => void; label?: string; form?: string; ariaLabel?: string }) {
    return (
        <button type="button" role="switch" aria-checked={checked} aria-label={ariaLabel} className="switch" form={form} onClick={() => onChange(!checked)}>
            <span className="switch-track" aria-hidden="true">
                <span className="switch-thumb" />
            </span>
            {label ? <span className="switch-label">{label}</span> : null}
        </button>
    );
}

export function Spinner({ size = 14 }: { size?: number }) {
    return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

export function Segmented<T extends string>({
    label,
    value,
    options,
    onChange,
    size,
}: {
    label: string;
    value: T;
    options: { value: T; label: ReactNode; title?: string }[];
    onChange: (value: T) => void;
    size?: "sm";
}) {
    const refs = useRef<(HTMLButtonElement | null)[]>([]);
    const move = (index: number) => {
        const wrapped = (index + options.length) % options.length;
        const next = options[wrapped];
        if (!next) return;
        onChange(next.value);
        refs.current[wrapped]?.focus();
    };
    return (
        <div className={size ? `segmented ${size}` : "segmented"} role="radiogroup" aria-label={label}>
            {options.map((option, index) => (
                <button
                    key={option.value}
                    ref={(node) => void (refs.current[index] = node)}
                    type="button"
                    role="radio"
                    title={option.title}
                    aria-label={option.title}
                    aria-checked={option.value === value}
                    tabIndex={option.value === value ? 0 : -1}
                    onClick={() => onChange(option.value)}
                    onKeyDown={(event) => {
                        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                            event.preventDefault();
                            move(index + 1);
                        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                            event.preventDefault();
                            move(index - 1);
                        }
                    }}
                >
                    {option.label}
                </button>
            ))}
        </div>
    );
}

export interface TabSpec {
    href: string;
    label: string;
    count?: number;
    current: boolean;
    /** Why the tab has nothing behind it, shown as its tooltip. It stays in place, dimmed. */
    disabled?: string;
}

/** True for a plain key press outside a text field, for page shortcuts. */
export function isShortcut(event: KeyboardEvent) {
    const target = event.target;
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName))) return false;
    return true;
}

/** Tabs that `[` and `]` step through. */
/** True once `ref`'s element has scrolled up to the top of the window, where it sticks. */
function useStuck(ref: { current: HTMLElement | null }) {
    const [stuck, setStuck] = useState(false);
    useEffect(() => {
        const check = () => {
            const element = ref.current;
            setStuck(element !== null && window.scrollY > 0 && element.getBoundingClientRect().top <= 0.5);
        };
        check();
        window.addEventListener("scroll", check, { passive: true });
        window.addEventListener("resize", check);
        return () => {
            window.removeEventListener("scroll", check);
            window.removeEventListener("resize", check);
        };
    }, [ref]);
    return stuck;
}

/** Tabs as links. `lead` shows before them once they stick to the top, such as the item's name. */
export function Tabs({ tabs, label, lead }: { tabs: TabSpec[]; label: string; lead?: ReactNode }) {
    const nav = useRef<HTMLElement>(null);
    const stuck = useStuck(nav);
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (!isShortcut(event) || (event.key !== "[" && event.key !== "]")) return;
            const usable = tabs.filter((tab) => !tab.disabled || tab.current);
            const index = usable.findIndex((tab) => tab.current);
            const next = usable[(index + (event.key === "]" ? 1 : -1) + usable.length) % usable.length];
            if (next && !next.current) navigate(next.href, { scroll: "keep" });
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [tabs]);
    return (
        <nav ref={nav} className={stuck && lead ? "tabs stuck" : "tabs"} aria-label={label}>
            {lead ? (
                <div className="tabs-lead" aria-hidden={!stuck}>
                    {lead}
                </div>
            ) : null}
            <div className="tabs-inner">
                {tabs.map((tab) =>
                    tab.disabled && !tab.current ? (
                        <span key={tab.href} className="tab disabled" aria-disabled="true" title={tab.disabled}>
                            {tab.label}
                            {tab.count !== undefined ? <span className="count">{tab.count}</span> : null}
                        </span>
                    ) : (
                        <Link key={tab.href} href={tab.href} scroll="keep" className="tab" aria-current={tab.current ? "page" : undefined} title={tab.disabled}>
                            {tab.label}
                            {tab.count !== undefined ? <span className="count">{tab.count}</span> : null}
                        </Link>
                    ),
                )}
            </div>
        </nav>
    );
}

export function CopyButton({ value, label, className = "btn icon sm ghost" }: { value: string; label: string; className?: string }) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 1500);
        return () => window.clearTimeout(timer);
    }, [copied]);
    const copy = async () => {
        if (await copyText(value)) setCopied(true);
        else toast("Couldn't copy: the browser blocked the clipboard", { tone: "warning" });
    };
    return (
        <button type="button" className={className} title={label} aria-label={label} onClick={() => void copy()}>
            {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
        </button>
    );
}

export interface MenuItem {
    label: string;
    icon?: ReactNode;
    href?: string;
    download?: boolean | string;
    external?: boolean;
    disabled?: boolean;
    title?: string;
    onSelect?: () => void;
}

/** A "⋯" button with a short list of actions. Escape or a click outside closes it. */
export function Menu({ label, items, className }: { label: string; items: MenuItem[]; className?: string }) {
    const [open, setOpen] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    const menuId = useId();
    useEffect(() => {
        if (!open) return;
        const onPointer = (event: PointerEvent) => {
            if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                setOpen(false);
                button.current?.focus();
            }
        };
        document.addEventListener("pointerdown", onPointer);
        document.addEventListener("keydown", onKey);
        root.current?.querySelector<HTMLElement>("[role=menuitem]:not([aria-disabled=true])")?.focus();
        return () => {
            document.removeEventListener("pointerdown", onPointer);
            document.removeEventListener("keydown", onKey);
        };
    }, [open]);
    const moveFocus = (step: number) => {
        const nodes = [...(root.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not([aria-disabled=true])") ?? [])];
        const index = nodes.findIndex((node) => node === document.activeElement);
        nodes[(index + step + nodes.length) % nodes.length]?.focus();
    };
    return (
        <div className={className ? `menu ${className}` : "menu"} ref={root}>
            <button
                ref={button}
                type="button"
                className="btn icon ghost"
                aria-label={label}
                title={label}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                onClick={() => setOpen(!open)}
            >
                <IconMore size={16} />
            </button>
            {open ? (
                <div
                    className="menu-pop"
                    role="menu"
                    id={menuId}
                    aria-label={label}
                    onKeyDown={(event) => {
                        if (event.key === "ArrowDown") {
                            event.preventDefault();
                            moveFocus(1);
                        } else if (event.key === "ArrowUp") {
                            event.preventDefault();
                            moveFocus(-1);
                        }
                    }}
                >
                    {items.map((item) => {
                        const content = (
                            <>
                                {item.icon}
                                <span>{item.label}</span>
                            </>
                        );
                        if (item.href && !item.disabled) {
                            return (
                                <a
                                    key={item.label}
                                    role="menuitem"
                                    className="menu-item"
                                    href={item.href}
                                    download={item.download}
                                    target={item.external ? "_blank" : undefined}
                                    rel={item.external ? "noreferrer noopener" : undefined}
                                    title={item.title}
                                    onClick={() => setOpen(false)}
                                >
                                    {content}
                                </a>
                            );
                        }
                        return (
                            <button
                                key={item.label}
                                type="button"
                                role="menuitem"
                                className="menu-item"
                                aria-disabled={item.disabled || undefined}
                                title={item.title}
                                onClick={() => {
                                    if (item.disabled) return;
                                    setOpen(false);
                                    item.onSelect?.();
                                }}
                            >
                                {content}
                            </button>
                        );
                    })}
                </div>
            ) : null}
        </div>
    );
}
