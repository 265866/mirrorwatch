import { useState, type ReactNode } from "react";
import type { Disk, ItemSummary, Overview as OverviewData } from "../api/types";
import { IconChevronRight, IconPlay } from "../components/icons";
import { Page } from "../components/Shell";
import { Empty, ErrorState, KindIcon, LinkedText, Meta, Pill, Skeleton, SkeletonList, Spinner, StatusIcon } from "../components/ui";
import { formatBytes, formatFull, formatWhen, plural, refKind, refName } from "../lib/format";
import { refreshOverview, runPassNow, useOverview } from "../lib/overviewStore";
import { Link, withQuery } from "../lib/router";
import { itemBytes, itemHref, itemStatus, type Tone } from "../lib/status";
import { useNow } from "../lib/useApi";

const GB = 1_000_000_000;

export function OverviewPage() {
    const overview = useOverview();
    const data = overview.data;
    return (
        <Page
            title="Overview"
            updatedAt={overview.updatedAt}
            refreshing={overview.loading}
            onRefresh={() => void refreshOverview()}
            head={data ? <Headline data={data} running={overview.passRequested} /> : <HeadlineLoading error={overview.error} />}
        >
            {data ? (
                <>
                    {overview.error ? <ErrorState message={`Showing the last read: ${overview.error}`} onRetry={() => void refreshOverview()} /> : null}
                    <ItemsList items={data.items} />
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

function verdict(items: ItemSummary[], diskLow: boolean): { tone: Tone; text: string } {
    const watched = items.filter((item) => item.watched);
    const attention = watched.filter((item) => itemStatus(item).attention);
    const takenDown = attention.filter((item) => item.availability === "taken_down").length;
    const gone = attention.filter((item) => item.availability === "gone").length;
    const failing = attention.length - takenDown - gone;
    const parts: string[] = [];
    if (takenDown) parts.push(`${takenDown} taken down`);
    if (gone) parts.push(`${gone} gone`);
    if (failing) parts.push(`${failing} failing`);
    if (diskLow) parts.push("disk low");
    if (parts.length > 0) return { tone: takenDown || gone || diskLow ? "danger" : "warning", text: parts.join(" · ") };
    if (watched.length === 0) return { tone: "neutral", text: "Nothing watched" };
    const unchecked = watched.filter((item) => item.availability === "unknown").length;
    if (unchecked > 0) return { tone: "neutral", text: `${watched.length - unchecked} up · ${unchecked} not checked yet` };
    return { tone: "ok", text: watched.length === 1 ? "The 1 item is up" : `All ${watched.length} items up` };
}

function Headline({ data, running }: { data: OverviewData; running: boolean }) {
    const now = useNow();
    const diskLow = data.disk.free_bytes < data.disk.min_free_gb * GB;
    const { tone, text } = verdict(data.items, diskLow);
    const pass = data.last_pass;
    const passRunning = running || (pass !== null && pass.finished_at === null);
    const watched = data.items.filter((item) => item.watched).length;
    return (
        <div className="headline">
            <StatusIcon tone={tone} size={24} />
            <div className="headline-text">
                <h1 tabIndex={-1}>{text}</h1>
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
                <DiskStrip disk={data.disk} low={diskLow} />
            </div>
            <button
                type="button"
                className="btn primary headline-action"
                onClick={() => void runPassNow()}
                disabled={passRunning}
                aria-busy={passRunning || undefined}
            >
                {passRunning ? <Spinner /> : <IconPlay size={12} />}
                {passRunning ? "Running…" : "Run now"}
            </button>
        </div>
    );
}

/** One line: what mirrorwatch takes on disk, the free space, and the min_free_gb line. */
function DiskStrip({ disk, low }: { disk: Disk; low: boolean }) {
    const total = Math.max(disk.total_bytes, 1);
    const used = disk.total_bytes - disk.free_bytes;
    const other = Math.max(0, used - disk.data_bytes);
    const minFree = disk.min_free_gb * GB;
    const markerLeft = Math.max(0, Math.min(100, ((disk.total_bytes - minFree) / total) * 100));
    const summary = `${formatBytes(disk.data_bytes)} mirrorwatch, ${formatBytes(other)} other, ${formatBytes(disk.free_bytes)} free of ${formatBytes(disk.total_bytes)}; alerts below ${disk.min_free_gb} GB free, keeps ${disk.reserve_gb} GB in reserve`;
    return (
        <div className={low ? "disk-strip low" : "disk-strip"} title={summary}>
            <span className="disk-strip-label">
                <strong>{formatBytes(disk.data_bytes)}</strong> mirrorwatch
            </span>
            <span className="disk-bar" role="img" aria-label={summary}>
                <span className="data" style={{ width: `max(2px, ${(disk.data_bytes / total) * 100}%)` }} />
                <span className="other" style={{ width: `${(other / total) * 100}%` }} />
                <span className="marker" style={{ left: `${markerLeft}%` }} />
            </span>
            <span className={low ? "tone-danger" : undefined}>
                {formatBytes(disk.free_bytes)} free of {formatBytes(disk.total_bytes)}
            </span>
        </div>
    );
}

function ItemsList({ items }: { items: ItemSummary[] }) {
    const [showUnwatched, setShowUnwatched] = useState(false);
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
    const sorted = [...items].sort((a, b) => itemStatus(a).rank - itemStatus(b).rank || a.name.localeCompare(b.name));
    const watched = sorted.filter((item) => item.watched);
    const unwatched = sorted.filter((item) => !item.watched);
    return (
        <section className="list items-list" aria-label="Items">
            <div className="list-head" aria-hidden="true">
                <span>Item</span>
                <span>Status</span>
                <span className="hide-phone">Last copy</span>
                <span className="num hide-phone" title="Git copy plus kept files, on disk">
                    Size
                </span>
            </div>
            {watched.map((item) => (
                <ItemRow key={item.key} item={item} />
            ))}
            {unwatched.length > 0 ? (
                <>
                    <button type="button" className="list-group-toggle" aria-expanded={showUnwatched} onClick={() => setShowUnwatched(!showUnwatched)}>
                        <IconChevronRight size={14} className={showUnwatched ? "icon chevron open" : "icon chevron"} />
                        Not watched
                        <span className="count">{unwatched.length}</span>
                    </button>
                    {showUnwatched ? unwatched.map((item) => <ItemRow key={item.key} item={item} />) : null}
                </>
            ) : null}
        </section>
    );
}

/** Why a row isn't plain "Up": the takedown notice, the error, or a force-push, linked where it helps. */
function Reasons({ item }: { item: ItemSummary }) {
    const now = useNow();
    const parts: ReactNode[] = [];
    if (item.availability === "taken_down") {
        parts.push(
            <span key="down" className="tone-danger">
                {item.availability_detail ? <LinkedText text={item.availability_detail} /> : "taken down upstream"}
            </span>,
        );
    } else if (item.availability === "gone") {
        parts.push(
            <span key="gone" className="tone-gone">
                {item.availability_detail ? <LinkedText text={item.availability_detail} /> : "deleted upstream"}
            </span>,
        );
    } else if (item.consecutive_failures > 0 && item.last_error) {
        parts.push(
            <span key="error" className="tone-warning" title={item.last_error}>
                {item.last_error}
            </span>,
        );
    }
    const rewrite = item.rewritten;
    if (rewrite) {
        const base = itemHref(item.kind, item.name);
        parts.push(
            <Link
                key="rewrite"
                className="reason-link tone-warning"
                href={withQuery(`${base}/compare`, { ref: rewrite.ref, from: rewrite.from, to: rewrite.to })}
                title={formatFull(rewrite.at)}
            >
                {refName(rewrite.ref)} {refKind(rewrite.ref) === "tag" ? "moved" : "force-pushed"} {formatWhen(rewrite.at, now)}
            </Link>,
        );
    }
    if (parts.length === 0) return null;
    return <Meta className="item-reason">{parts}</Meta>;
}

function ItemRow({ item }: { item: ItemSummary }) {
    const now = useNow();
    const status = itemStatus(item);
    const href = itemHref(item.kind, item.name);
    const bytes = itemBytes(item);
    return (
        <div className="list-row item-row">
            <span className="cell-item">
                <KindIcon kind={item.kind} />
                <span className="cell-item-text">
                    <span className="item-line">
                        <Link href={href} className="item-name row-link">
                            {item.name}
                        </Link>
                        {item.note ? <span className="item-note">{item.note}</span> : null}
                    </span>
                    <Reasons item={item} />
                </span>
            </span>
            <span className="cell-status">
                <Pill tone={item.watched ? status.tone : "neutral"}>{status.label}</Pill>
            </span>
            <span className="hide-phone muted" title={item.last_success_at ? formatFull(item.last_success_at) : undefined}>
                {item.last_success_at ? formatWhen(item.last_success_at, now) : "never"}
            </span>
            <span className="num hide-phone" title={`git ${formatBytes(item.git_bytes)} · files ${formatBytes(item.stored_bytes)}`}>
                {bytes > 0 ? formatBytes(bytes) : <span className="faint">—</span>}
            </span>
        </div>
    );
}
