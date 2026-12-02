import { useState, type ReactNode } from "react";
import type { Disk, ItemSummary, Overview as OverviewData } from "../api/types";
import { IconBranch, IconChevronRight, IconPlay, IconSearch } from "../components/icons";
import { Page } from "../components/Shell";
import { ReasonText, stateSentence } from "../components/StateReason";
import { Empty, ErrorState, KindIcon, Meta, Pill, Skeleton, SkeletonList, Spinner, StatusIcon } from "../components/ui";
import { formatBytes, formatFull, formatWhen, plural, refKind, refName } from "../lib/format";
import { refreshOverview, runPassNow, useOverview } from "../lib/overviewStore";
import { Link, navigate, withQuery } from "../lib/router";
import { failureRun, itemBytes, itemHref, itemStatus, type Tone } from "../lib/status";
import { useNow } from "../lib/useApi";

const GB = 1_000_000_000;

/** What a headline count filters the list to. */
type StatusFilter = "taken_down" | "gone" | "failing";

function needsAttention(item: ItemSummary, filter: StatusFilter) {
    if (!item.watched || !itemStatus(item).attention) return false;
    if (filter === "failing") return item.availability !== "taken_down" && item.availability !== "gone";
    return item.availability === filter;
}

export function OverviewPage() {
    const overview = useOverview();
    const data = overview.data;
    const [statusFilter, setStatusFilter] = useState<StatusFilter | null>(null);
    return (
        <Page
            title="Overview"
            updatedAt={overview.updatedAt}
            refreshing={overview.loading}
            onRefresh={() => void refreshOverview()}
            actions={data ? <RunNowButton compact running={overview.passRequested || (data.last_pass !== null && data.last_pass.finished_at === null)} /> : null}
            head={data ? <Headline data={data} running={overview.passRequested} filter={statusFilter} onFilter={setStatusFilter} /> : <HeadlineLoading error={overview.error} />}
        >
            {data ? (
                <>
                    {overview.error ? <ErrorState message={`Showing the last read: ${overview.error}`} onRetry={() => void refreshOverview()} /> : null}
                    <ItemsList items={data.items} statusFilter={statusFilter} onClearStatus={() => setStatusFilter(null)} />
                </>
            ) : overview.error ? null : (
                <div className="list">
                    <SkeletonList rows={7} />
                </div>
            )}
        </Page>
    );
}

function HeadlineLoading({ error }: { error: string | null }) {
    if (error) {
        return (
            <div className="headline">
                <StatusIcon tone="neutral" size={24} />
                <div className="headline-text">
                    <h1 tabIndex={-1}>Status unknown</h1>
                    <ErrorState message={error} onRetry={() => void refreshOverview()} />
                </div>
            </div>
        );
    }
    return (
        <div className="headline" aria-busy="true">
            <Skeleton width={24} height={24} />
            <div className="headline-text">
                <Skeleton width={280} height={22} />
                <Skeleton width={360} height={12} />
            </div>
        </div>
    );
}

const FILTER_LABEL: Record<StatusFilter, { label: string; tone: Tone }> = {
    taken_down: { label: "taken down", tone: "danger" },
    gone: { label: "gone", tone: "gone" },
    failing: { label: "failing", tone: "warning" },
};

/**
 * The headline: each count that needs attention in its status color, as a button that filters the
 * list to it; or "All 7 up" when nothing does.
 */
function HeadlineCounts({ items, diskLow, filter, onFilter }: { items: ItemSummary[]; diskLow: boolean; filter: StatusFilter | null; onFilter: (filter: StatusFilter | null) => void }) {
    const watched = items.filter((item) => item.watched);
    const counts = (Object.keys(FILTER_LABEL) as StatusFilter[]).map((key) => ({ key, count: watched.filter((item) => needsAttention(item, key)).length })).filter((entry) => entry.count > 0);
    const parts: ReactNode[] = counts.map(({ key, count }) => {
        const { label, tone } = FILTER_LABEL[key];
        const pressed = filter === key;
        return (
            <button
                key={key}
                type="button"
                className="headline-count"
                aria-pressed={pressed}
                title={pressed ? "Show every item" : `Show only the ${count} ${label}`}
                onClick={() => onFilter(pressed ? null : key)}
            >
                <span className={`status-dot ${tone}`} aria-hidden="true" />
                {count} {label}
            </button>
        );
    });
    if (diskLow) {
        parts.push(
            <span key="disk" className="headline-count static">
                <span className="status-dot danger" aria-hidden="true" />
                disk low
            </span>,
        );
    }
    if (parts.length === 0) {
        const unchecked = watched.filter((item) => item.availability === "unknown").length;
        const text = watched.length === 0 ? "Nothing watched" : unchecked > 0 ? `${watched.length - unchecked} up · ${unchecked} not checked yet` : `All ${watched.length} up`;
        return (
            <h1 tabIndex={-1} className="headline-title">
                <span className="headline-count static">
                    <span className={`status-dot ${watched.length === 0 || unchecked > 0 ? "neutral" : "ok"}`} aria-hidden="true" />
                    {text}
                </span>
            </h1>
        );
    }
    return (
        <h1 tabIndex={-1} className="headline-title">
            {parts.map((part, index) => (
                <span key={index} className="headline-part">
                    {index > 0 ? <span className="headline-sep" aria-hidden="true">·</span> : null}
                    {part}
                </span>
            ))}
        </h1>
    );
}

function RunNowButton({ running, compact }: { running: boolean; compact?: boolean }) {
    return (
        <button
            type="button"
            className={compact ? "btn sm phone-only strip-run" : "btn primary headline-action desktop-only"}
            onClick={() => void runPassNow()}
            disabled={running}
            aria-busy={running || undefined}
            title={running ? "A pass is running" : "Check every item now"}
        >
            {running ? <Spinner /> : <IconPlay size={12} />}
            {running ? "Running…" : "Run pass"}
        </button>
    );
}

function Headline({ data, running, filter, onFilter }: { data: OverviewData; running: boolean; filter: StatusFilter | null; onFilter: (filter: StatusFilter | null) => void }) {
    const now = useNow();
    const diskLow = data.disk.free_bytes < data.disk.min_free_gb * GB;
    const pass = data.last_pass;
    const passRunning = running || (pass !== null && pass.finished_at === null);
    const watched = data.items.filter((item) => item.watched).length;
    return (
        <div className="headline">
            <div className="headline-text">
                <HeadlineCounts items={data.items} diskLow={diskLow} filter={filter} onFilter={onFilter} />
                <Meta className="headline-sub">
                    <span>{plural(watched, "item")}</span>
                    {passRunning ? (
                        <span>pass running</span>
                    ) : pass?.finished_at ? (
                        <span title={`${formatFull(pass.finished_at)} · checked ${plural(pass.items ?? 0, "item")}, ${plural(pass.failures ?? 0, "failure")}`}>
                            last pass {formatWhen(pass.finished_at, now)}
                        </span>
                    ) : (
                        <span>no pass yet</span>
                    )}
                    {!passRunning && data.next_pass_at ? (
                        <span title={`${formatFull(data.next_pass_at)} · every ${data.interval_minutes} min`}>next {formatWhen(data.next_pass_at, now)}</span>
                    ) : null}
                </Meta>
                <DiskStrip disk={data.disk} />
            </div>
            <RunNowButton running={passRunning} />
        </div>
    );
}

/** One line: a bar of the used space with a thin mark at the alert level, then free, the alert level and the archive. */
function DiskStrip({ disk }: { disk: Disk }) {
    const total = Math.max(disk.total_bytes, 1);
    const used = disk.total_bytes - disk.free_bytes;
    const minFree = disk.min_free_gb * GB;
    // Amber once free space is within twice the alert level, red below it.
    const state = disk.free_bytes < minFree ? "low" : disk.free_bytes < minFree * 2 ? "near" : "ok";
    const percent = Math.round((used / total) * 100);
    const markerLeft = Math.max(0, Math.min(100, ((disk.total_bytes - minFree) / total) * 100));
    return (
        <div className={`disk-strip ${state}`}>
            <span className="disk-strip-label">Disk</span>
            <span
                className="disk-bar"
                role="img"
                aria-label={`${percent}% used; alerts below ${disk.min_free_gb} GB free`}
                title={`${percent}% used · the mark is the alert level, ${disk.min_free_gb} GB free`}
            >
                <span className="used" style={{ width: `${(used / total) * 100}%` }} />
                <span className="marker" style={{ left: `${markerLeft}%` }} title={`Alert at ${disk.min_free_gb} GB free`} />
            </span>
            <Meta>
                <span>
                    {percent}%<span className="hide-phone"> used</span>
                </span>
                <span className={state === "low" ? "tone-danger" : state === "near" ? "tone-warning" : undefined}>
                    {formatBytes(disk.free_bytes)} free<span className="hide-phone"> of {formatBytes(disk.total_bytes)}</span>
                </span>
                <span className="hide-phone">alert below {disk.min_free_gb} GB</span>
                <span className="hide-phone" title={`Kept copies on this disk; downloads stop short of the last ${disk.reserve_gb} GB`}>archive {formatBytes(disk.data_bytes)}</span>
            </Meta>
        </div>
    );
}

function ItemsList({ items, statusFilter, onClearStatus }: { items: ItemSummary[]; statusFilter: StatusFilter | null; onClearStatus: () => void }) {
    const [showUnwatched, setShowUnwatched] = useState(false);
    const [filter, setFilter] = useState("");
    if (items.length === 0) {
        return (
            <Empty
                action={
                    <Link className="btn sm" href="/watchlist">
                        Add to watchlist
                    </Link>
                }
            >
                Nothing watched
            </Empty>
        );
    }
    const needle = filter.trim().toLowerCase();
    const matches = (item: ItemSummary) =>
        (!statusFilter || needsAttention(item, statusFilter)) && (!needle || item.name.toLowerCase().includes(needle) || (item.note ?? "").toLowerCase().includes(needle));
    const sorted = [...items].filter(matches).sort((a, b) => itemStatus(a).rank - itemStatus(b).rank || a.name.localeCompare(b.name));
    const watched = sorted.filter((item) => item.watched);
    const unwatched = sorted.filter((item) => !item.watched);
    return (
        <>
            <div className="list-toolbar">
                <label className="filter-field">
                    <IconSearch size={13} className="icon faint" />
                    <input
                        className="filter-input"
                        data-filter
                        value={filter}
                        onChange={(event) => setFilter(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === "Escape") {
                                setFilter("");
                                event.currentTarget.blur();
                            } else if (event.key === "Enter" && needle && sorted[0]) {
                                navigate(itemHref(sorted[0].kind, sorted[0].name));
                            }
                        }}
                        placeholder="Filter"
                        aria-label="Filter items"
                        title="Filter items; Enter opens the first match"
                    />
                    {filter ? null : <kbd className="hide-phone">/</kbd>}
                </label>
            </div>
            <section className="list items-list" aria-label="Items">
                <div className="list-head">
                    <span aria-hidden="true">Item</span>
                    <span aria-hidden="true">Status</span>
                    <span className="hide-phone" aria-hidden="true">
                        Reason
                    </span>
                    <span className="hide-phone" aria-hidden="true">
                        Last copy
                    </span>
                    <span className="num cell-size hide-phone" aria-hidden="true" title="Git copy plus kept files, on disk">
                        Size
                    </span>
                </div>
                {watched.map((item) => (
                    <ItemRow key={item.key} item={item} />
                ))}
                {sorted.length === 0 ? <p className="empty">{needle ? `No item matches “${filter}”` : "No item"}</p> : null}
                {statusFilter ? (
                    <button type="button" className="list-group-toggle" onClick={onClearStatus}>
                        Showing {FILTER_LABEL[statusFilter].label} only · show all {items.filter((item) => item.watched).length}
                    </button>
                ) : null}
                {unwatched.length > 0 ? (
                    <>
                        <button type="button" className="list-group-toggle" aria-expanded={showUnwatched || needle !== ""} onClick={() => setShowUnwatched(!showUnwatched)}>
                            <IconChevronRight size={14} className={showUnwatched || needle ? "icon chevron open" : "icon chevron"} />
                            Not watched
                            <span className="count">{unwatched.length}</span>
                        </button>
                        {showUnwatched || needle ? unwatched.map((item) => <ItemRow key={item.key} item={item} />) : null}
                    </>
                ) : null}
            </section>
        </>
    );
}

/** Why a row isn't plain "Up", in secondary text: the pill carries the color. A failure leads with its run. */
function reasonText(item: ItemSummary): ReactNode {
    const sentence = stateSentence(item);
    if (!sentence) return null;
    const failing = item.consecutive_failures > 0 && item.availability !== "taken_down" && item.availability !== "gone";
    return failing ? `${failureRun(item.consecutive_failures)} · ${sentence}` : <ReasonText text={sentence} />;
}

function RewriteChip({ item, className }: { item: ItemSummary; className: string }) {
    const now = useNow();
    const rewrite = item.rewritten;
    if (!rewrite) return null;
    return (
        <Link
            className={`chip-link event ${className}`}
            href={withQuery(`${itemHref(item.kind, item.name)}/compare`, { ref: rewrite.ref, from: rewrite.from, to: rewrite.to })}
            title={`${refName(rewrite.ref)} ${refKind(rewrite.ref) === "tag" ? "moved" : "force-pushed"} · ${formatFull(rewrite.at)} · open the compare`}
        >
            <IconBranch size={12} />
            {refName(rewrite.ref)} {refKind(rewrite.ref) === "tag" ? "moved" : "force-pushed"} · {formatWhen(rewrite.at, now)}
        </Link>
    );
}

function ItemRow({ item }: { item: ItemSummary }) {
    const now = useNow();
    const status = itemStatus(item);
    const href = itemHref(item.kind, item.name);
    const bytes = itemBytes(item);
    const reason = reasonText(item);
    const plainReason = status.tone === "warning" ? status.label : (stateSentence(item) ?? undefined);
    const copied = item.last_success_at ? formatWhen(item.last_success_at, now) : null;
    return (
        <div className={item.watched ? "list-row item-row" : "list-row item-row unwatched"}>
            <span className="cell-item">
                <KindIcon kind={item.kind} />
                <span className="cell-item-text">
                    <Link href={href} className="item-name row-link" data-row>
                        {item.name}
                    </Link>
                    {item.note ? <span className="item-note">{item.note}</span> : null}
                    {/* Below 1000 px the chip moves under the name, where it has room. */}
                    <RewriteChip item={item} className="chip-under" />
                </span>
            </span>
            <span className="cell-status">
                <Pill tone={status.tone}>{status.word}</Pill>
            </span>
            <span className="cell-reason">
                {reason ? (
                    <span className="reason-text" title={plainReason}>
                        {reason}
                    </span>
                ) : null}
                <RewriteChip item={item} className="chip-beside" />
            </span>
            <span className="cell-copy muted" title={item.last_success_at ? formatFull(item.last_success_at) : undefined}>
                {copied ?? "never"}
            </span>
            <span className="cell-size num" title={`git ${formatBytes(item.git_bytes)} · files ${formatBytes(item.stored_bytes)}`}>
                {bytes > 0 ? formatBytes(bytes) : <span className="faint">—</span>}
            </span>
            <Meta className="cell-phone-meta">
                <span>{copied ? `copied ${copied}` : "never copied"}</span>
                {bytes > 0 ? <span>{formatBytes(bytes)}</span> : null}
            </Meta>
        </div>
    );
}
