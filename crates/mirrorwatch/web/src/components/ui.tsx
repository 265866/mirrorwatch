import { useEffect, useId, useRef, type ReactNode } from "react";
import type { Kind } from "../api/types";
import { Link } from "../lib/router";
import type { Tone } from "../lib/status";
import { IconBox, IconBranch, IconCircleAlert } from "./icons";

export function Skeleton({ width = "100%", height = 12 }: { width?: string | number; height?: number }) {
    return <span className="skeleton" style={{ width, height }} />;
}

export function SkeletonRows({ rows = 3 }: { rows?: number }) {
    const widths = ["92%", "78%", "85%", "70%", "88%"];
    return (
        <div className="skeleton-rows" aria-hidden="true">
            {Array.from({ length: rows }, (_, index) => (
                <Skeleton key={index} width={widths[index % widths.length]} />
            ))}
        </div>
    );
}

export function ErrorRow({ message, onRetry }: { message: string; onRetry?: () => void }) {
    return (
        <div className="error-row" role="alert">
            <IconCircleAlert size={14} />
            <span>{message}</span>
            {onRetry ? (
                <button type="button" className="btn sm" onClick={onRetry}>
                    Retry
                </button>
            ) : null}
        </div>
    );
}

interface SectionProps {
    title: ReactNode;
    caption?: ReactNode;
    action?: ReactNode;
    /** The first load is running: without content, the body shows a skeleton. */
    loading?: boolean;
    /** Without content the error takes the body; with content it sits above it, marked stale. */
    error?: string | null;
    onRetry?: () => void;
    /** Draws the body in a hairline card (the default) or leaves it bare. */
    card?: boolean;
    children?: ReactNode;
}

/** A titled block with its loading, error and stale states. */
export function Section({ title, caption, action, loading, error, onRetry, card = true, children }: SectionProps) {
    const titleId = useId();
    const hasContent = children !== null && children !== undefined && children !== false;
    let body: ReactNode = children;
    if (!hasContent) {
        if (error) body = <ErrorRow message={error} onRetry={onRetry} />;
        else if (loading) body = <SkeletonRows />;
        else body = null;
    }
    return (
        <section className="section" aria-labelledby={titleId} aria-busy={(loading && !hasContent) || undefined}>
            <div className="section-head">
                <h2 id={titleId} className="section-title">
                    {title}
                </h2>
                {caption ? <span className="section-caption">{caption}</span> : null}
                {hasContent && error ? <span className="stale">Stale</span> : null}
                {action ? <div className="section-action">{action}</div> : null}
            </div>
            {hasContent && error ? <ErrorRow message={error} onRetry={onRetry} /> : null}
            {body === null ? null : card ? <div className="card">{body}</div> : body}
        </section>
    );
}

export function StatGroup({ children, label }: { children: ReactNode; label?: string }) {
    return (
        <div className="stat-group" role={label ? "group" : undefined} aria-label={label}>
            {children}
        </div>
    );
}

export function StatTile({
    label,
    value,
    sub,
    tone,
    loading,
}: {
    label: ReactNode;
    value: ReactNode;
    sub?: ReactNode;
    tone?: Tone;
    loading?: boolean;
}) {
    return (
        <div className="stat" aria-busy={loading || undefined}>
            <div className="stat-label">{label}</div>
            {loading ? (
                <>
                    <div style={{ margin: "4px 0 6px" }}>
                        <Skeleton width="60%" height={22} />
                    </div>
                    <Skeleton width="80%" />
                </>
            ) : (
                <>
                    <div className={tone && tone !== "info" ? `stat-value ${tone}` : "stat-value"}>{value}</div>
                    {sub ? <div className="stat-sub">{sub}</div> : null}
                </>
            )}
        </div>
    );
}

export function Pill({ tone, children, dot = true }: { tone: Tone; children: ReactNode; dot?: boolean }) {
    return <span className={`pill ${tone}${dot ? "" : " plain"}`}>{children}</span>;
}

export function Tag({ tone, children }: { tone: Tone; children: ReactNode }) {
    return <span className={`tag ${tone}`}>{children}</span>;
}

export function KindIcon({ kind, size = 14 }: { kind: Kind; size?: number }) {
    const label = kind === "github" ? "GitHub" : "Hugging Face";
    return (
        <span role="img" aria-label={label} title={label} style={{ display: "inline-flex" }}>
            {kind === "github" ? <IconBranch size={size} /> : <IconBox size={size} />}
        </span>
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
                    <a key={index} href={part} target="_blank" rel="noreferrer noopener">
                        {part}
                    </a>
                ) : (
                    part
                ),
            )}
        </>
    );
}

export function Segmented<T extends string>({
    label,
    value,
    options,
    onChange,
}: {
    label: string;
    value: T;
    options: { value: T; label: string }[];
    onChange: (value: T) => void;
}) {
    const refs = useRef<(HTMLButtonElement | null)[]>([]);
    const move = (index: number) => {
        const next = options[(index + options.length) % options.length];
        if (!next) return;
        onChange(next.value);
        refs.current[(index + options.length) % options.length]?.focus();
    };
    return (
        <div className="segments" role="radiogroup" aria-label={label}>
            {options.map((option, index) => (
                <button
                    key={option.value}
                    ref={(node) => void (refs.current[index] = node)}
                    type="button"
                    role="radio"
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
}

export function Tabs({ tabs, label }: { tabs: TabSpec[]; label: string }) {
    return (
        <nav className="tabs" aria-label={label}>
            {tabs.map((tab) => (
                <Link key={tab.href} href={tab.href} aria-current={tab.current ? "page" : undefined}>
                    {tab.label}
                    {tab.count !== undefined ? <span className="count">{tab.count}</span> : null}
                </Link>
            ))}
        </nav>
    );
}

/** A modal confirm on the native dialog, which traps focus and closes on Escape. */
export function ConfirmDialog({
    open,
    title,
    body,
    confirmLabel,
    busy,
    error,
    onConfirm,
    onClose,
}: {
    open: boolean;
    title: string;
    body: ReactNode;
    confirmLabel: string;
    busy?: boolean;
    error?: string | null;
    onConfirm: () => void;
    onClose: () => void;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const dialog = ref.current;
        if (!dialog) return;
        if (open && !dialog.open) dialog.showModal();
        if (!open && dialog.open) dialog.close();
    }, [open]);
    const titleId = useId();
    return (
        <dialog ref={ref} className="dialog" aria-labelledby={titleId} onClose={onClose}>
            <h2 id={titleId}>{title}</h2>
            <p>{body}</p>
            {error ? <p className="form-error">{error}</p> : null}
            <div className="dialog-actions">
                <button type="button" className="btn" onClick={onClose}>
                    Cancel
                </button>
                <button type="button" className="btn danger" onClick={onConfirm} disabled={busy}>
                    {confirmLabel}
                </button>
            </div>
        </dialog>
    );
}
