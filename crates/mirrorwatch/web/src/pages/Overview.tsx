import { api } from "../api/client";
import type { Disk, ItemSummary, Overview as OverviewData, Pass } from "../api/types";
import { IconAlertTriangle, IconBan, IconCheckCircle, IconCircleAlert, IconXCircle } from "../components/icons";
import { Page } from "../components/Shell";
import { ErrorRow, KindIcon, LinkedText, Pill, Section, SkeletonRows, StatGroup, StatTile } from "../components/ui";
import { formatAgo, formatBytes, formatCount, formatDateTime, formatDuration } from "../lib/format";
import { refreshOverview, useOverview } from "../lib/overviewStore";
import { Link, navigate } from "../lib/router";
import { FAILURE_ALERT_THRESHOLD, itemHref, itemStatus, KIND_LABEL } from "../lib/status";
import { useAction, useNow } from "../lib/useApi";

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
            aside={<Rail data={data} error={overview.error} />}
        >
            {data ? <Tiles data={data} /> : <TilesLoading />}
            <Section
                title="Items"
                caption={data ? formatCount(data.items.length) : undefined}
                action={
                    <Link href="/watchlist" className="arrow-link">
                        Watchlist →
                    </Link>
                }
                loading={!data}
                error={overview.error}
                onRetry={() => void refreshOverview()}
            >
                {data ? <ItemsTable items={data.items} /> : null}
            </Section>
        </Page>
    );
}

function TilesLoading() {
    return (
        <StatGroup>
            {["Items", "Up", "Down", "Failing", "Stored"].map((label) => (
                <StatTile key={label} label={label} value="" loading />
            ))}
        </StatGroup>
    );
}

function Tiles({ data }: { data: OverviewData }) {
    const items = data.items;
    const github = items.filter((item) => item.kind === "github").length;
    const takenDown = items.filter((item) => item.availability === "taken_down").length;
    const gone = items.filter((item) => item.availability === "gone").length;
    const up = items.filter((item) => item.availability === "available").length;
    const failing = items.filter((item) => item.consecutive_failures > 0).length;
    const alerted = items.filter((item) => item.consecutive_failures >= FAILURE_ALERT_THRESHOLD).length;
    const stored = items.reduce((sum, item) => sum + item.stored_bytes, 0);
    const files = items.reduce((sum, item) => sum + item.files, 0);
    return (
        <StatGroup label="Totals">
            <StatTile
                label="Items"
                value={formatCount(items.length)}
                sub={`${github} GitHub · ${items.length - github} Hugging Face`}
            />
            <StatTile label="Up" value={formatCount(up)} tone={up === items.length ? "ok" : undefined} />
            <StatTile
                label="Down"
                value={formatCount(takenDown + gone)}
                sub={`${takenDown} taken down · ${gone} gone`}
                tone={takenDown + gone > 0 ? "danger" : undefined}
            />
            <StatTile
                label="Failing"
                value={formatCount(failing)}
                sub={failing > 0 ? `${alerted} at ${FAILURE_ALERT_THRESHOLD}+ in a row` : undefined}
                tone={failing > 0 ? "warning" : undefined}
            />
            <StatTile label="Stored" value={formatBytes(stored)} sub={`${formatCount(files)} files`} />
        </StatGroup>
    );
}

function ItemsTable({ items }: { items: ItemSummary[] }) {
    const now = useNow();
    if (items.length === 0) return <p className="empty">Nothing watched</p>;
    const sorted = [...items].sort(
        (a, b) => itemStatus(a).rank - itemStatus(b).rank || a.name.localeCompare(b.name),
    );
    return (
        <div className="table-scroll">
            <table className="table">
                <thead>
                    <tr>
                        <th scope="col">Item</th>
                        <th scope="col">Status</th>
                        <th scope="col" className="hide-phone">Last copy</th>
                        <th scope="col" className="hide-narrow">
                            Last check
                        </th>
                        <th scope="col" className="numeric hide-narrow" title="Snapshots or revisions">
                            Versions
                        </th>
                        <th scope="col" className="numeric hide-narrow" title="Release or model files">
                            Files
                        </th>
                        <th scope="col" className="numeric hide-phone">
                            Stored
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {sorted.map((item) => {
                        const status = itemStatus(item);
                        const href = itemHref(item.kind, item.name);
                        return (
                            <tr key={item.key} className="clickable" onClick={() => navigate(href)}>
                                <td>
                                    <div className="item-name">
                                        <span className="kind-icon">
                                            <KindIcon kind={item.kind} />
                                            <Link href={href} onClick={(event) => event.stopPropagation()}>
                                                <span style={{ color: "var(--text-primary)" }}>{item.name}</span>
                                            </Link>
                                        </span>
                                        {item.note ? <span className="note">{item.note}</span> : null}
                                    </div>
                                </td>
                                <td>
                                    <span style={{ display: "inline-flex", gap: 6 }}>
                                        <Pill tone={status.tone}>{status.label}</Pill>
                                        {!item.watched ? <Pill tone="info" dot={false}>Not watched</Pill> : null}
                                    </span>
                                </td>
                                <td className="hide-phone" title={item.last_success_at ? formatDateTime(item.last_success_at) : undefined}>
                                    {formatAgo(item.last_success_at, now)}
                                </td>
                                <td
                                    className="hide-narrow muted"
                                    title={item.last_checked_at ? formatDateTime(item.last_checked_at) : undefined}
                                >
                                    {formatAgo(item.last_checked_at, now)}
                                </td>
                                <td className="numeric hide-narrow">{formatCount(item.versions)}</td>
                                <td className="numeric hide-narrow">{formatCount(item.files)}</td>
                                <td className="numeric hide-phone">{formatBytes(item.stored_bytes)}</td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}

function Rail({ data, error }: { data: OverviewData | null; error: string | null }) {
    if (!data) {
        return (
            <>
                <div className="verdict">
                    <span className="verdict-icon faint">
                        <IconCircleAlert size={22} />
                    </span>
                    <div className="verdict-body">
                        <h2 className="verdict-headline">{error ? "Status unknown" : "Loading"}</h2>
                        {error ? <ErrorRow message={error} onRetry={() => void refreshOverview()} /> : <SkeletonRows rows={2} />}
                    </div>
                </div>
            </>
        );
    }
    const attention = data.items.filter((item) => itemStatus(item).attention);
    const diskLow = data.disk.free_bytes < data.disk.min_free_gb * GB;
    return (
        <>
            <Verdict attention={attention} diskLow={diskLow} total={data.items.length} lastPass={data.last_pass} />
            {attention.length > 0 ? <NeedsAttention items={attention} /> : null}
            <Passes data={data} />
            <DiskBlock disk={data.disk} low={diskLow} />
        </>
    );
}

function Verdict({
    attention,
    diskLow,
    total,
    lastPass,
}: {
    attention: ItemSummary[];
    diskLow: boolean;
    total: number;
    lastPass: Pass | null;
}) {
    const now = useNow();
    const down = attention.filter((item) => item.availability !== "available" && item.availability !== "unknown");
    const failing = attention.length - down.length;
    let state: "ok" | "warning" | "danger" = "ok";
    let headline: string;
    const parts: string[] = [];
    const takenDown = down.filter((item) => item.availability === "taken_down").length;
    const gone = down.length - takenDown;
    if (takenDown) parts.push(`${takenDown} taken down`);
    if (gone) parts.push(`${gone} gone`);
    if (failing) parts.push(`${failing} failing`);
    if (diskLow) parts.push("disk low");
    if (down.length > 0 || diskLow) state = "danger";
    else if (failing > 0) state = "warning";
    if (parts.length === 0) headline = total === 0 ? "Nothing watched" : `All ${total} up`;
    else headline = parts.join(" · ");
    const detail = lastPass
        ? lastPass.finished_at
            ? `Last pass ${formatAgo(lastPass.finished_at, now)}, ${lastPass.failures ?? 0} ${lastPass.failures === 1 ? "failure" : "failures"}`
            : `Pass running since ${formatAgo(lastPass.started_at, now)}`
        : "No pass yet";
    const Icon = state === "ok" ? IconCheckCircle : state === "warning" ? IconAlertTriangle : IconXCircle;
    return (
        <section className="verdict" aria-label="Status">
            <span className={`verdict-icon tone-${state}`} style={{ color: `var(--status-${state})` }}>
                <Icon size={22} />
            </span>
            <div className="verdict-body">
                <h2 className="verdict-headline">{headline}</h2>
                <p className="verdict-detail">{detail}</p>
            </div>
        </section>
    );
}

function NeedsAttention({ items }: { items: ItemSummary[] }) {
    const now = useNow();
    const sorted = [...items].sort((a, b) => itemStatus(a).rank - itemStatus(b).rank);
    return (
        <section className="rail-block" aria-label="Needs attention">
            <div className="rail-head">
                <h2 className="rail-title">Needs attention</h2>
                <span className="rail-count">{items.length}</span>
            </div>
            <ul className="rail-body">
                {sorted.map((item) => {
                    const status = itemStatus(item);
                    const Icon = item.availability === "taken_down" ? IconBan : item.availability === "gone" ? IconXCircle : IconAlertTriangle;
                    const since = item.availability_changed_at ?? item.last_checked_at;
                    return (
                        <li key={item.key} className="rail-item">
                            <span className="rail-item-icon" style={{ color: `var(--status-${status.tone})` }}>
                                <Icon size={16} />
                            </span>
                            <div style={{ minWidth: 0 }}>
                                <p className="rail-item-meta">
                                    <span className={`tone-${status.tone}`}>{status.label}</span>
                                    <span>·</span>
                                    <span>{KIND_LABEL[item.kind]}</span>
                                    {since && status.tone === "danger" ? (
                                        <>
                                            <span>·</span>
                                            <span title={formatDateTime(since)}>{formatAgo(since, now)}</span>
                                        </>
                                    ) : null}
                                </p>
                                <p className="rail-item-title">
                                    <Link href={itemHref(item.kind, item.name)}>{item.name}</Link>
                                </p>
                                {item.availability === "taken_down" || item.availability === "gone" ? (
                                    <p className="rail-item-detail">
                                        {item.availability_detail ? (
                                            <>
                                                <LinkedText text={item.availability_detail} />{" "}
                                            </>
                                        ) : null}
                                        Last copy {formatAgo(item.last_success_at, now)}.
                                    </p>
                                ) : item.last_error ? (
                                    <p className="rail-item-detail mono">{item.last_error}</p>
                                ) : null}
                            </div>
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}

function Passes({ data }: { data: OverviewData }) {
    const now = useNow();
    const action = useAction();
    const pass = data.last_pass;
    const running = pass !== null && pass.finished_at === null;
    const start = () =>
        void action.run(async () => {
            await api.startPass();
            await refreshOverview();
        });
    return (
        <section className="rail-block" aria-label="Passes">
            <div className="rail-head">
                <h2 className="rail-title">Passes</h2>
                <span className="section-caption">every {data.interval_minutes} min</span>
            </div>
            <div className="rail-body">
                <dl className="facts">
                    <dt>Last pass</dt>
                    <dd>
                        {pass ? (
                            <span title={formatDateTime(pass.started_at)}>
                                {running ? `running, started ${formatAgo(pass.started_at, now)}` : formatAgo(pass.finished_at, now)}
                            </span>
                        ) : (
                            "none yet"
                        )}
                    </dd>
                    {pass && pass.finished_at ? (
                        <>
                            <dt>Took</dt>
                            <dd>{formatDuration(pass.started_at, pass.finished_at)}</dd>
                            <dt>Checked</dt>
                            <dd>
                                {pass.items ?? "—"} items,{" "}
                                <span className={pass.failures ? "tone-warning" : undefined}>
                                    {pass.failures ?? 0} {pass.failures === 1 ? "failure" : "failures"}
                                </span>
                            </dd>
                        </>
                    ) : null}
                    <dt>Next pass</dt>
                    <dd title={data.next_pass_at ? formatDateTime(data.next_pass_at) : undefined}>
                        {data.next_pass_at ? formatAgo(data.next_pass_at, now) : running ? "after this one" : "—"}
                    </dd>
                </dl>
            </div>
            <div className="rail-actions" style={{ paddingTop: 10 }}>
                <button type="button" className="btn primary sm" onClick={start} disabled={running || action.busy}>
                    {running ? "Running" : action.busy ? "Starting" : "Run now"}
                </button>
                {action.error ? <span className="form-error">{action.error}</span> : null}
            </div>
        </section>
    );
}

function DiskBlock({ disk, low }: { disk: Disk; low: boolean }) {
    const total = Math.max(disk.total_bytes, 1);
    const used = disk.total_bytes - disk.free_bytes;
    const other = Math.max(0, used - disk.data_bytes);
    const minFree = disk.min_free_gb * GB;
    const markerLeft = Math.max(0, Math.min(100, ((disk.total_bytes - minFree) / total) * 100));
    return (
        <section className="rail-block" aria-label="Disk">
            <div className="rail-head">
                <h2 className="rail-title">Disk</h2>
                {low ? <span className="tag danger">Below min free</span> : null}
            </div>
            <div className="rail-body">
                <div className="rail-pad">
                    <div className="num" style={{ fontSize: "var(--fs-body)" }}>
                        <strong style={{ fontWeight: 600 }}>{formatBytes(disk.free_bytes)}</strong>{" "}
                        <span className="muted">free of {formatBytes(disk.total_bytes)}</span>
                    </div>
                    <div
                        className={low ? "disk-bar low" : "disk-bar"}
                        role="img"
                        aria-label={`${formatBytes(disk.data_bytes)} mirrorwatch, ${formatBytes(other)} other, ${formatBytes(disk.free_bytes)} free`}
                    >
                        <span className="data" style={{ width: `${(disk.data_bytes / total) * 100}%` }} />
                        <span className="other" style={{ width: `${(other / total) * 100}%` }} />
                        <span className="marker" style={{ left: `${markerLeft}%` }} title={`min_free_gb ${disk.min_free_gb}`} />
                    </div>
                    <div className="disk-legend">
                        <span>
                            <i style={{ background: "var(--accent)" }} />
                            mirrorwatch {formatBytes(disk.data_bytes)}
                        </span>
                        <span>
                            <i style={{ background: "var(--text-quaternary)" }} />
                            other {formatBytes(other)}
                        </span>
                    </div>
                </div>
                <dl className="facts" style={{ borderTop: "1px solid var(--border-color)" }}>
                    <dt>min_free_gb</dt>
                    <dd>
                        {disk.min_free_gb} GB{" "}
                        <span className={low ? "tone-danger" : "faint"}>
                            {low ? "below" : `${formatBytes(Math.max(0, disk.free_bytes - minFree))} above`}
                        </span>
                    </dd>
                    <dt>reserve_gb</dt>
                    <dd>{disk.reserve_gb} GB</dd>
                </dl>
            </div>
        </section>
    );
}
