import {
    Badge,
    Button,
    DataTable,
    EmptyState,
    FilterBar,
    formatBytes,
    formatCount,
    formatPercent,
    Headline,
    type HeadlinePart,
    type HeadlineState,
    LinkButton,
    MetaRow,
    Meter,
    Page,
    RelativeTime,
    SearchField,
    Section,
    type TableColumn,
} from "pergola";
import { useState, type ReactNode } from "react";
import type { Disk, ItemSummary, Overview as OverviewData } from "../api/types";
import { IconBranch, IconPlay } from "../components/icons";
import { ReasonText, stateSentence } from "../components/StateReason";
import { ItemStatus, KindIcon } from "../components/status";
import { type Read, retryOf } from "../lib/data";
import { refKind, refName } from "../lib/format";
import { overview, runPassNow, usePassRequested } from "../lib/overview";
import { navigate, withQuery } from "../lib/router";
import { failureRun, itemBytes, itemHref, itemStatus } from "../lib/status";
import { fullDate } from "../lib/times";

const GB = 1_000_000_000;

/** What a headline count filters the list to. */
type StatusFilter = "taken_down" | "gone" | "failing";

const FILTERS: Record<StatusFilter, { label: string; state: HeadlineState }> = {
    taken_down: { label: "taken down", state: "problem" },
    gone: { label: "gone", state: "problem" },
    failing: { label: "failing", state: "warning" },
};

function needsAttention(item: ItemSummary, filter: StatusFilter) {
    if (!item.watched || !itemStatus(item).attention) return false;
    if (filter === "failing") return item.availability !== "taken_down" && item.availability !== "gone";
    return item.availability === filter;
}

export function OverviewPage() {
    const read = overview.use();
    const { data, error } = read;
    const [filter, setFilter] = useState<StatusFilter | null>(null);
    return (
        <Page
            title="Overview"
            documentTitle="mirrorwatch"
            updatedAt={read.updatedAt}
            refreshError={error}
            refreshing={read.loading}
            onRefresh={read.reload}
            headline={data ? <Situation data={data} read={read} filter={filter} onFilter={setFilter} /> : <LoadingHeadline read={read} />}
        >
            {data || !error ? <Items items={data?.items ?? null} filter={filter} onClearFilter={() => setFilter(null)} /> : null}
        </Page>
    );
}

/** As tall as the headline that takes its place, so nothing under it moves. */
function LoadingHeadline({ read }: { read: Read<OverviewData> }) {
    if (read.error) return <Headline state="loading" title="" error={read.error} onRetry={retryOf(read)} />;
    return (
        <Headline
            state="loading"
            title="Loading the overview"
            // Not seen. On a phone the facts take two lines, so the usual ones hold their place.
            detail={
                <div aria-hidden="true" style={{ visibility: "hidden" }}>
                    <MetaRow>
                        <span>8 items</span>
                        <span>last pass 12 min ago</span>
                        <span>next in 48 min</span>
                        <span>archive 20.8 MB</span>
                    </MetaRow>
                </div>
            }
            action={<RunButton running={false} disabled />}
        >
            <div className="disk-meter">
                <Meter label="Disk" value={null} valueText="Loading" marker={{ value: 1, label: "Alert level" }} />
            </div>
        </Headline>
    );
}

function RunButton({ running, disabled }: { running: boolean; disabled?: boolean }) {
    return (
        <Button variant="primary" icon={<IconPlay size={12} />} busy={running} busyLabel="Running…" disabled={disabled} title={running ? "A pass is running" : "Check every item now"} onClick={() => void runPassNow()}>
            Run pass
        </Button>
    );
}

/** Each count that needs attention, as a button that filters the list to it, or "All 7 up" when nothing does. */
function situation(data: OverviewData, diskLow: boolean, filter: StatusFilter | null, onFilter: (filter: StatusFilter | null) => void): { state: HeadlineState; title: string | HeadlinePart[] } {
    const watched = data.items.filter((item) => item.watched);
    const parts = (Object.keys(FILTERS) as StatusFilter[]).flatMap((id): HeadlinePart[] => {
        const count = watched.filter((item) => needsAttention(item, id)).length;
        const { label, state } = FILTERS[id];
        return count === 0 ? [] : [{ id, text: `${count} ${label}`, state, pressed: filter === id, onToggle: (on) => onFilter(on ? id : null) }];
    });
    if (diskLow) parts.push({ id: "disk", text: "disk low", state: "problem" });
    if (parts.length > 0) return { state: parts.some(({ state }) => state === "problem") ? "problem" : "warning", title: parts };
    if (watched.length === 0) return { state: "idle", title: "Nothing watched" };
    const unchecked = watched.filter((item) => item.availability === "unknown").length;
    const up = watched.filter((item) => item.availability === "available").length;
    const others = watched.length - unchecked - up;
    if (up === watched.length) return { state: "good", title: `All ${up} up` };
    return { state: "idle", title: [`${up} up`, unchecked > 0 ? `${unchecked} not checked yet` : "", others > 0 ? `${others} in another state` : ""].filter(Boolean).join(" · ") };
}

function Situation({ data, read, filter, onFilter }: { data: OverviewData; read: Read<OverviewData>; filter: StatusFilter | null; onFilter: (filter: StatusFilter | null) => void }) {
    const { disk, last_pass: pass } = data;
    const passRunning = usePassRequested() || (pass !== null && pass.finished_at === null);
    return (
        <Headline
            {...situation(data, disk.free_bytes < disk.min_free_gb * GB, filter, onFilter)}
            error={read.error}
            onRetry={retryOf(read)}
            detail={
                <MetaRow>
                    <span>{formatCount(data.items.filter((item) => item.watched).length, "item")}</span>
                    {passRunning ? (
                        <span>pass running</span>
                    ) : pass?.finished_at ? (
                        <span title={`${fullDate(pass.finished_at)} · checked ${formatCount(pass.items ?? 0, "item")}, ${formatCount(pass.failures ?? 0, "failure")}`}>
                            last pass <RelativeTime at={pass.finished_at} />
                        </span>
                    ) : (
                        <span>no pass yet</span>
                    )}
                    {!passRunning && data.next_pass_at ? (
                        <span title={`${fullDate(data.next_pass_at)} · every ${data.interval_minutes} min`}>
                            next <RelativeTime at={data.next_pass_at} />
                        </span>
                    ) : null}
                    <span title={`Kept copies on this disk; downloads stop short of the last ${disk.reserve_gb} GB`}>archive {formatBytes(disk.data_bytes)}</span>
                </MetaRow>
            }
            action={<RunButton running={passRunning} />}
        >
            <DiskMeter disk={disk} />
        </Headline>
    );
}

/** The used space, with a mark where alerts start. Amber once free space is within twice that level, red below it. */
function DiskMeter({ disk }: { disk: Disk }) {
    const total = Math.max(disk.total_bytes, 1);
    const used = disk.total_bytes - disk.free_bytes;
    const alertAt = disk.min_free_gb * GB;
    // By the same comparisons as the headline's "disk low", which leave out the limit itself.
    const tone = disk.free_bytes < alertAt ? "danger" : disk.free_bytes < alertAt * 2 ? "warning" : undefined;
    return (
        <div className="disk-meter">
            <Meter
                label="Disk"
                value={used}
                max={total}
                valueText={`${formatPercent(used / total, { digits: 0 })} used, ${formatBytes(disk.free_bytes)} free of ${formatBytes(disk.total_bytes)}`}
                tone={tone}
                marker={{ value: Math.max(0, total - alertAt), label: `Alert below ${disk.min_free_gb} GB free` }}
            />
        </div>
    );
}

const rowKey = (item: ItemSummary) => item.key;
const rowState = (item: ItemSummary) => ({ href: itemHref(item.kind, item.name), muted: !item.watched });

const COLUMNS: TableColumn<ItemSummary>[] = [
    {
        id: "item",
        header: "Item",
        width: "2.7fr",
        cell: (item) => (
            <>
                <KindIcon kind={item.kind} size={14} /> <span title={item.name}>{item.name}</span>
            </>
        ),
        card: { line: 1 },
    },
    { id: "status", header: "Status", width: "104px", cell: (item) => <ItemStatus item={item} />, card: { line: 1, side: "end" } },
    { id: "reason", header: "Reason", width: "2.5fr", cell: reasonOf, card: { line: 3, side: "full" } },
    { id: "rewritten", header: "Rewritten", width: "2.1fr", wrap: true, cell: (item) => <RewriteBadge item={item} />, card: { line: 4, side: "full" } },
    { id: "note", header: "Note", kind: "muted", width: "1.3fr", cell: (item) => item.note, card: { line: 2, side: "full" } },
    { id: "copy", header: "Last copy", kind: "muted", width: "84px", cell: (item) => <RelativeTime at={item.last_success_at} titlePrefix="Last copied" />, card: { line: 5, label: true } },
    {
        id: "size",
        header: "Size",
        kind: "number",
        width: "72px",
        cell: (item) => (itemBytes(item) > 0 ? <span title={`git ${formatBytes(item.git_bytes)} · files ${formatBytes(item.stored_bytes)}`}>{formatBytes(itemBytes(item))}</span> : null),
        card: { line: 5, side: "end" },
    },
];

/** Why an item isn't plain "Up". A failure leads with its run. */
function reasonOf(item: ItemSummary): ReactNode {
    const sentence = stateSentence(item);
    if (!sentence) return null;
    if (item.availability === "taken_down" || item.availability === "gone") return <ReasonText text={sentence} />;
    return `${failureRun(item.consecutive_failures)} · ${sentence}`;
}

function RewriteBadge({ item }: { item: ItemSummary }) {
    const rewrite = item.rewritten;
    if (!rewrite) return null;
    const verb = refKind(rewrite.ref) === "tag" ? "moved" : "force-pushed";
    return (
        <Badge
            tone="warning"
            icon={<IconBranch size={11} />}
            href={withQuery(`${itemHref(item.kind, item.name)}/compare`, { ref: rewrite.ref, from: rewrite.from, to: rewrite.to })}
            title={`${refName(rewrite.ref)} ${verb} · ${fullDate(rewrite.at)} · open the compare`}
        >
            {refName(rewrite.ref)} {verb} <RelativeTime at={rewrite.at} />
        </Badge>
    );
}

/** The list. `items` is null until the first read, which draws placeholders in the same places. */
function Items({ items, filter, onClearFilter }: { items: ItemSummary[] | null; filter: StatusFilter | null; onClearFilter: () => void }) {
    const [showUnwatched, setShowUnwatched] = useState(false);
    const [search, setSearch] = useState("");
    if (items?.length === 0) {
        return (
            <EmptyState
                title="Nothing watched"
                action={
                    <LinkButton size="sm" href="/watchlist">
                        Add to watchlist
                    </LinkButton>
                }
            />
        );
    }
    const needle = search.trim().toLowerCase();
    const matches = (item: ItemSummary) => (!filter || needsAttention(item, filter)) && (!needle || item.name.toLowerCase().includes(needle) || (item.note ?? "").toLowerCase().includes(needle));
    const sorted = (items ?? []).filter(matches).sort((a, b) => itemStatus(a).rank - itemStatus(b).rank || a.name.localeCompare(b.name));
    const watched = sorted.filter((item) => item.watched);
    const unwatched = sorted.filter((item) => !item.watched);
    return (
        <>
            <FilterBar
                label="Filter items"
                search={
                    <div className="tip" title="Filter items; Enter opens the first match">
                        <SearchField
                            label="Filter items"
                            placeholder="Filter"
                            shortcut="/"
                            value={search}
                            onChange={setSearch}
                            onEnter={() => {
                                const top = watched[0] ?? unwatched[0];
                                if (needle && top) navigate(itemHref(top.kind, top.name));
                            }}
                            onKeyDown={(event) => {
                                // One Escape clears the filter and leaves it, so the page's own keys work again.
                                if (event.key !== "Escape") return;
                                event.preventDefault();
                                setSearch("");
                                event.currentTarget.blur();
                            }}
                        />
                    </div>
                }
                result={filter ? `Showing ${FILTERS[filter].label} only` : undefined}
                active={filter ? 1 : 0}
                onClear={onClearFilter}
            />
            <Section aria-label="Items">
                <DataTable
                    label="Items"
                    columns={COLUMNS}
                    rowKey={rowKey}
                    rowState={rowState}
                    cardsBelow={960}
                    loading={items === null}
                    loadingRows={7}
                    filtered={filter !== null || needle !== ""}
                    noMatch={needle ? `No item matches “${search}”` : "No item"}
                    {...(unwatched.length > 0
                        ? {
                              groups: [
                                  { id: "watched", title: "Watched", count: watched.length, rows: watched },
                                  { id: "unwatched", title: "Not watched", count: unwatched.length, rows: unwatched, open: showUnwatched || needle !== "", onOpenChange: setShowUnwatched },
                              ],
                          }
                        : { rows: watched })}
                />
            </Section>
        </>
    );
}
