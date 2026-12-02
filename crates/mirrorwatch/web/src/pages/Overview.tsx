import { useState } from "react";
import type { Disk, ItemSummary, Overview as OverviewData } from "../api/types";
import { IconChevronRight, IconPlay } from "../components/icons";
import { Page } from "../components/Shell";
import { Empty, ErrorState, KindIcon, LinkedText, Pill, Skeleton, SkeletonList, Spinner, StatusIcon, When } from "../components/ui";
import { formatBytes, formatCount, formatDuration, formatFull, formatWhen, plural } from "../lib/format";
import { refreshOverview, runPassNow, useOverview } from "../lib/overviewStore";
import { Link } from "../lib/router";
import { itemHref, itemStatus, KIND_LABEL, type Tone } from "../lib/status";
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
            rail={data ? <Rail data={data} /> : null}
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
                    <h1>Status unknown</h1>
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

interface Verdict {
    tone: Tone;
    text: string;
}

function verdict(items: ItemSummary[], diskLow: boolean): Verdict {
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
    const stored = data.items.reduce((sum, item) => sum + item.stored_bytes, 0);
    const pass = data.last_pass;
    const passRunning = running || (pass !== null && pass.finished_at === null);
    const watched = data.items.filter((item) => item.watched).length;
    return (
        <div className="headline">
            <StatusIcon tone={tone} size={24} />
            <div className="headline-text">
                <h1>{text}</h1>
                <p className="headline-sub">
                    <span>{plural(watched, "item")}</span>
                    <span>{formatBytes(stored)} stored</span>
                    {passRunning ? (
                        <span>pass running</span>
                    ) : pass?.finished_at ? (
                        <span title={formatFull(pass.finished_at)}>last pass {formatWhen(pass.finished_at, now)}</span>
                    ) : (
                        <span>no pass yet</span>
                    )}
                    {!passRunning && data.next_pass_at ? (
                        <span title={formatFull(data.next_pass_at)}>next {formatWhen(data.next_pass_at, now)}</span>
                    ) : null}
                </p>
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

function ItemsList({ items }: { items: ItemSummary[] }) {
    const [showUnwatched, setShowUnwatched] = useState(false);
    if (items.length === 0) {
        return (
            <div className="list">
                <Empty
                    action={
                        <Link className="btn sm" href="/watchlist">
                            Add to watchlist
                        </Link>
                    }
                >
                    Nothing watched
                </Empty>
            </div>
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
                <span className="num hide-narrow" title="Snapshots or revisions">
                    Versions
                </span>
                <span className="num hide-narrow" title="Release or model files">
                    Files
                </span>
                <span className="num hide-phone">Stored</span>
            </div>
            {watched.map((item) => (
                <ItemRow key={item.key} item={item} />
            ))}
            {unwatched.length > 0 ? (
                <>
                    <button
                        type="button"
                        className="list-group-toggle"
                        aria-expanded={showUnwatched}
                        onClick={() => setShowUnwatched(!showUnwatched)}
                    >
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

function ItemRow({ item }: { item: ItemSummary }) {
    const now = useNow();
    const status = itemStatus(item);
    return (
        <Link href={itemHref(item.kind, item.name)} className="list-row item-row">
            <span className="cell-item">
                <KindIcon kind={item.kind} />
                <span className="cell-item-text">
                    <span className="item-name">{item.name}</span>
                    {item.note ? <span className="item-note">{item.note}</span> : null}
                </span>
            </span>
            <span className="cell-status">
                <Pill tone={item.watched ? status.tone : "neutral"}>{status.label}</Pill>
            </span>
            <span className="hide-phone muted" title={item.last_success_at ? formatFull(item.last_success_at) : undefined}>
                {item.last_success_at ? formatWhen(item.last_success_at, now) : "never"}
            </span>
            <span className="num hide-narrow">{formatCount(item.versions)}</span>
            <span className="num hide-narrow">{formatCount(item.files)}</span>
            <span className="num hide-phone">{item.stored_bytes > 0 ? formatBytes(item.stored_bytes) : <span className="faint">—</span>}</span>
        </Link>
    );
}

function Rail({ data }: { data: OverviewData }) {
    const attention = data.items.filter((item) => itemStatus(item).attention);
    return (
        <>
            {attention.length > 0 ? <NeedsAttention items={attention} /> : null}
            <StatusCard data={data} />
        </>
    );
}

function NeedsAttention({ items }: { items: ItemSummary[] }) {
    const sorted = [...items].sort((a, b) => itemStatus(a).rank - itemStatus(b).rank || a.name.localeCompare(b.name));
    return (
        <section className="rail-section" aria-labelledby="needs-attention">
            <h2 className="rail-title" id="needs-attention">
                Needs attention <span className="count danger">{items.length}</span>
            </h2>
            <ul className="attention-list">
                {sorted.map((item) => (
                    <AttentionItem key={item.key} item={item} />
                ))}
            </ul>
        </section>
    );
}

function AttentionItem({ item }: { item: ItemSummary }) {
    const status = itemStatus(item);
    const down = item.availability === "taken_down" || item.availability === "gone";
    const since = down ? item.availability_changed_at : item.last_checked_at;
    return (
        <li className="attention-item">
            <StatusIcon tone={status.tone} size={16} />
            <div className="attention-body">
                <p className="attention-meta">
                    <span className={`tone-${status.tone} strong`}>{status.label}</span>
                    <span>{KIND_LABEL[item.kind]}</span>
                    {since ? <When at={since} /> : null}
                </p>
                <Link className="attention-name" href={itemHref(item.kind, item.name)}>
                    {item.name}
                </Link>
                {down ? (
                    <p className="attention-detail">
                        {item.availability_detail ? (
                            <>
                                <LinkedText text={item.availability_detail} />{" "}
                            </>
                        ) : null}
                        <span className="faint">
                            Last copy {item.last_success_at ? <When at={item.last_success_at} /> : "never"}
                        </span>
                    </p>
                ) : item.last_error ? (
                    <p className="attention-detail mono">{item.last_error}</p>
                ) : null}
            </div>
        </li>
    );
}

function StatusCard({ data }: { data: OverviewData }) {
    const now = useNow();
    const pass = data.last_pass;
    const running = pass !== null && pass.finished_at === null;
    return (
        <section className="rail-section status-section" aria-labelledby="passes-title">
            <h2 className="rail-title" id="passes-title">
                Passes <span className="faint">every {data.interval_minutes} min</span>
            </h2>
            <dl className="facts">
                <dt>Last</dt>
                <dd>
                    {pass ? (
                        running ? (
                            <span title={formatFull(pass.started_at)}>running, started {formatWhen(pass.started_at, now)}</span>
                        ) : (
                            <When at={pass.finished_at ?? pass.started_at} />
                        )
                    ) : (
                        <span className="faint">none yet</span>
                    )}
                </dd>
                {pass?.finished_at ? (
                    <>
                        <dt>Took</dt>
                        <dd>{formatDuration(pass.started_at, pass.finished_at)}</dd>
                        <dt>Checked</dt>
                        <dd>
                            {plural(pass.items ?? 0, "item")}
                            {", "}
                            <span className={pass.failures ? "tone-warning" : undefined}>{plural(pass.failures ?? 0, "failure")}</span>
                        </dd>
                    </>
                ) : null}
                <dt>Next</dt>
                <dd>{data.next_pass_at ? <When at={data.next_pass_at} /> : running ? "after this one" : <span className="faint">—</span>}</dd>
            </dl>
            <DiskBlock disk={data.disk} />
        </section>
    );
}

function DiskBlock({ disk }: { disk: Disk }) {
    const total = Math.max(disk.total_bytes, 1);
    const used = disk.total_bytes - disk.free_bytes;
    const other = Math.max(0, used - disk.data_bytes);
    const minFree = disk.min_free_gb * GB;
    const low = disk.free_bytes < minFree;
    const markerLeft = Math.max(0, Math.min(100, ((disk.total_bytes - minFree) / total) * 100));
    return (
        <div className="disk" aria-labelledby="disk-title">
            <div className="disk-head">
                <h3 id="disk-title" className="rail-subtitle">
                    Disk
                </h3>
                <span className="num">
                    <strong className={low ? "tone-danger" : undefined}>{formatBytes(disk.free_bytes)}</strong>{" "}
                    <span className="muted">free of {formatBytes(disk.total_bytes)}</span>
                </span>
            </div>
            <div
                className={low ? "disk-bar low" : "disk-bar"}
                role="img"
                aria-label={`${formatBytes(disk.data_bytes)} mirrorwatch, ${formatBytes(other)} other, ${formatBytes(disk.free_bytes)} free; min free ${disk.min_free_gb} GB`}
            >
                <span className="data" style={{ width: `max(2px, ${(disk.data_bytes / total) * 100}%)` }} />
                <span className="other" style={{ width: `${(other / total) * 100}%` }} />
                <span className="marker" style={{ left: `${markerLeft}%` }} title={`min_free_gb ${disk.min_free_gb}`} />
            </div>
            <div className="disk-legend">
                <span>
                    <i className="swatch data" />
                    mirrorwatch {formatBytes(disk.data_bytes)}
                </span>
                <span>
                    <i className="swatch other" />
                    other {formatBytes(other)}
                </span>
                <span>
                    <i className="swatch marker" />
                    min free {disk.min_free_gb} GB
                </span>
                <span className="faint">reserve {disk.reserve_gb} GB</span>
            </div>
        </div>
    );
}
