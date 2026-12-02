import { useState, type ReactNode } from "react";
import type { Disk, ItemSummary, Overview as OverviewData } from "../api/types";
import { IconBranch, IconChevronRight, IconPlay, IconSearch } from "../components/icons";
import { Page } from "../components/Shell";
import { ReasonText, stateSentence } from "../components/StateReason";
import { Empty, ErrorState, KindIcon, Meta, Pill, Skeleton, SkeletonList, Spinner, StatusIcon } from "../components/ui";
import { formatBytes, formatFull, formatWhen, plural, refKind, refName } from "../lib/format";
import { refreshOverview, runPassNow, useOverview } from "../lib/overviewStore";
import { Link, navigate, withQuery } from "../lib/router";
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
            width="medium"
            actions={data ? <RunNowButton compact running={overview.passRequested || (data.last_pass !== null && data.last_pass.finished_at === null)} /> : null}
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

function RunNowButton({ running, compact }: { running: boolean; compact?: boolean }) {
    return (
        <button
            type="button"
            className={compact ? "btn sm phone-only strip-run" : "btn primary headline-action desktop-only"}
            onClick={() => void runPassNow()}
            disabled={running}
            aria-busy={running || undefined}
            aria-label={running ? "Pass running" : "Run a pass now"}
            title={running ? "Pass running" : "Run a pass now"}
        >
            {running ? <Spinner /> : <IconPlay size={compact ? 14 : 12} />}
            {running ? "Running…" : "Run now"}
        </button>
    );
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
                <DiskStrip disk={data.disk} />
            </div>
            <RunNowButton running={passRunning} />
        </div>
    );
}

/** "Disk 494 GB free of 965 GB · archive 27 MB", a bar of the used space, and a tick at min free. */
function DiskStrip({ disk }: { disk: Disk }) {
    const total = Math.max(disk.total_bytes, 1);
    const used = disk.total_bytes - disk.free_bytes;
    const minFree = disk.min_free_gb * GB;
    const state = disk.free_bytes < minFree ? "low" : disk.free_bytes < minFree * 2 ? "near" : "ok";
    const percent = Math.round((used / total) * 100);
    const markerLeft = Math.max(0, Math.min(100, ((disk.total_bytes - minFree) / total) * 100));
    return (
        <div className={`disk-strip ${state}`}>
            <span className="disk-strip-label">Disk</span>
            <span className="disk-bar" role="img" aria-label={`${formatBytes(used)} used of ${formatBytes(disk.total_bytes)}; alert below ${disk.min_free_gb} GB free`}>
                <span className="used" style={{ width: `${(used / total) * 100}%` }} />
                <span className="marker" style={{ left: `${markerLeft}%` }} />
            </span>
            <Meta>
                <span>{percent}% used</span>
                <span className={state === "low" ? "tone-danger" : state === "near" ? "tone-warning" : undefined}>
                    {formatBytes(disk.free_bytes)} free of {formatBytes(disk.total_bytes)}
                </span>
                <span className="disk-threshold">
                    <i className="notch" aria-hidden="true" />
                    alert at {disk.min_free_gb} GB
                </span>
                <span title={`Kept copies on this disk; downloads stop short of the last ${disk.reserve_gb} GB`}>archive {formatBytes(disk.data_bytes)}</span>
            </Meta>
        </div>
    );
}

function ItemsList({ items }: { items: ItemSummary[] }) {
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
    const matches = (item: ItemSummary) => !needle || item.name.toLowerCase().includes(needle) || (item.note ?? "").toLowerCase().includes(needle);
    const sorted = [...items].filter(matches).sort((a, b) => itemStatus(a).rank - itemStatus(b).rank || a.name.localeCompare(b.name));
    const watched = sorted.filter((item) => item.watched);
    const unwatched = sorted.filter((item) => !item.watched);
    return (
        <section className="list items-list" aria-label="Items">
            <div className="list-head">
                <span className="filter-field">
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
                </span>
                <span aria-hidden="true">Status</span>
                <span className="hide-phone" aria-hidden="true">
                    Reason
                </span>
                <span className="hide-phone" aria-hidden="true">
                    Last copy
                </span>
                <span className="num hide-phone" aria-hidden="true" title="Git copy plus kept files, on disk">
                    Size
                </span>
            </div>
            {watched.map((item) => (
                <ItemRow key={item.key} item={item} />
            ))}
            {sorted.length === 0 ? <p className="empty">No item matches “{filter}”</p> : null}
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
    );
}

/** Why a row isn't plain "Up", in secondary text: the pill carries the color. */
function reasonText(item: ItemSummary): ReactNode {
    const sentence = stateSentence(item);
    return sentence ? <ReasonText text={sentence} /> : null;
}

function RewriteChip({ item }: { item: ItemSummary }) {
    const now = useNow();
    const rewrite = item.rewritten;
    if (!rewrite) return null;
    return (
        <Link
            className="chip-link event"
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
    const plainReason = item.availability_detail ?? item.last_error ?? undefined;
    const copied = item.last_success_at ? formatWhen(item.last_success_at, now) : null;
    return (
        <div className="list-row item-row">
            <span className="cell-item">
                <KindIcon kind={item.kind} />
                <span className="cell-item-text">
                    <Link href={href} className="item-name row-link" data-row>
                        {item.name}
                    </Link>
                    {item.note ? <span className="item-note">{item.note}</span> : null}
                </span>
            </span>
            <span className="cell-status">
                <Pill tone={item.watched ? status.tone : "neutral"}>{status.label}</Pill>
            </span>
            <span className="cell-reason">
                {reason ? (
                    <span className="reason-text" title={plainReason}>
                        {reason}
                    </span>
                ) : null}
                <RewriteChip item={item} />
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
