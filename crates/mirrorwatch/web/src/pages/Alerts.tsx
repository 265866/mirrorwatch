import { Badge, CodeText, EmptyState, IconExternalLink, KeyValue, KeyValueRow, MetaRow, Page, RelativeTime, Section, SEVERITY_TONE, SeverityTag, Skeleton } from "pergola";
import { useEffect, useState, type ReactNode } from "react";
import type { Alert, AlertCard, AlertField, AlertPart, ItemSummary } from "../api/types";
import { Markdown } from "../components/Markdown";
import { cleanError, ReasonText } from "../components/StateReason";
import { ToneLabel } from "../components/status";
import { markAlertsSeen, useAlerts } from "../lib/alerts";
import { retryOf } from "../lib/data";
import { overview } from "../lib/overview";
import { Link } from "../lib/router";
import { failureRun, itemHref, parseItemKey, type Tone } from "../lib/status";
import { fullDate, useTimeLabels } from "../lib/times";

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/;

interface Parsed {
    /** What happened: "Taken down", "Failing". */
    label: string;
    /** For a failure, how many in a row it was. */
    failures: number | null;
    tone: Tone;
    /** The same sentence the Overview and the item banner use for that state. */
    reason: string;
    /** When the last good copy was taken, from "Last successful copy: …", or "never". */
    lastCopy: string | null;
}

/**
 * An alert from before cards held only Discord text, such as `**github:a/b** was taken down. Reason: …\nLast
 * successful copy: 2026-12-02T01:42:36Z`. This reads the kind of event and its reason out of it, and
 * falls back to the whole text for wording it doesn't know.
 */
function parseAlert(alert: Alert): Parsed {
    let text = alert.message.replace(/\*\*/g, "");
    if (alert.item_key) text = text.replace(`${alert.item_key} `, "");
    const [first = "", ...restLines] = text.split("\n");
    const lastLine = restLines.find((line) => line.startsWith("Last successful copy:"));
    const lastCopy = lastLine ? (ISO.exec(lastLine)?.[0] ?? "never") : null;
    const rest = restLines.filter((line) => line !== lastLine).join(" ");
    const after = (match: RegExpExecArray) => `${first.slice(match[0].length)} ${rest}`.trim();
    let match = /^was taken down\.\s*/i.exec(first);
    if (match) return { label: "Taken down", failures: null, tone: "danger", reason: after(match) || "Taken down upstream", lastCopy };
    match = /^is gone:?\s*/i.exec(first);
    if (match) return { label: "Gone", failures: null, tone: "gone", reason: lastCopy === "never" ? "Not found upstream" : "Deleted upstream", lastCopy };
    match = /^failed (\d+) checks? in a row\.\s*(?:Last error:\s*)?/i.exec(first);
    if (match) {
        const failures = Number(match[1]);
        const reason = after(match);
        return { label: "Failing", failures, tone: "warning", reason: reason ? cleanError(reason, alert.item_key?.split(":")[1] ?? "") : "The check failed", lastCopy };
    }
    match = /^(?:is (?:available|being kept) again|(?:is )?back(?: up)?)[.:]?\s*/i.exec(first);
    if (match) return { label: "Back up", failures: null, tone: "ok", reason: after(match), lastCopy };
    const lower = text.toLowerCase();
    return {
        label: lower.includes("disk") ? "Disk low" : "Notice",
        failures: null,
        tone: lower.includes("disk") || lower.includes("fail") ? "warning" : "neutral",
        reason: `${first} ${rest}`.trim(),
        lastCopy,
    };
}

export function AlertsPage() {
    const alerts = useAlerts();
    const list = alerts.data;
    const items = overview.use().data?.items ?? [];
    // What was read before this visit, known once the first list is here. Newer alerts stay marked until
    // the next visit or Mark all read; the sidebar badge clears as soon as the page shows them.
    const [readBefore, setReadUntil] = useState<number | null>(null);
    if (list && readBefore === null) setReadUntil(alerts.seen);
    const readUntil = readBefore ?? alerts.seen;
    // After each read, so a marker the service didn't take is sent again.
    useEffect(() => {
        if (list) markAlertsSeen(list, alerts.seen);
    }, [list, alerts.readAt]);
    const unread = list?.filter((alert) => alert.id > readUntil).length ?? 0;
    const times = useTimeLabels((list ?? []).map((alert) => alert.created_at));
    return (
        <Page
            title="Alerts"
            count={list?.length}
            updatedAt={alerts.updatedAt}
            refreshError={alerts.error}
            refreshing={alerts.loading}
            onRefresh={alerts.reload}
            actions={unread > 0 ? [{ id: "read", label: "Mark all read", onSelect: () => setReadUntil(Math.max(readUntil, ...(list ?? []).map((alert) => alert.id))) }] : []}
        >
            <Section aria-label="Alerts" loading={alerts.loading} skeleton={<Skeleton lines={8} />} error={alerts.error} onRetry={retryOf(alerts)}>
                {!list ? null : list.length === 0 ? (
                    <EmptyState look="line" title="No alerts yet" />
                ) : (
                    <ul className="alert-list">
                        {list.map((alert, index) => (
                            <AlertRow key={alert.id} alert={alert} unread={alert.id > readUntil} items={items} when={times[index] ?? ""} />
                        ))}
                    </ul>
                )}
            </Section>
        </Page>
    );
}

/**
 * An alert, new ones tinted until they are marked read: how bad and when, then what happened. The
 * title opens the item and covers the row.
 */
function AlertRow({ alert, unread, items, when }: { alert: Alert; unread: boolean; items: ItemSummary[]; when: string }) {
    const { card } = alert;
    const parsed = card ? null : parseAlert(alert);
    return (
        <li className="alert pg-cover-host" data-tone={card ? SEVERITY_TONE[card.severity] : undefined} data-unread={unread || undefined}>
            <div className="alert-line">
                {parsed ? <ToneLabel tone={parsed.tone}>{parsed.label}</ToneLabel> : card ? <SeverityTag severity={card.severity} /> : null}
                <time className="faint" dateTime={alert.created_at} title={fullDate(alert.created_at)}>
                    {when}
                </time>
                {unread ? <Badge>unread</Badge> : null}
                {alert.delivered_at ? null : (
                    <span className="warning" title="Discord hasn't confirmed this one yet">
                        not sent yet
                    </span>
                )}
            </div>
            {card ? <CardBody alert={alert} card={card} /> : parsed ? <EventBody alert={alert} parsed={parsed} items={items} /> : null}
        </li>
    );
}

function AlertTitle({ itemKey, children }: { itemKey: string | null; children: ReactNode }) {
    const item = parseItemKey(itemKey);
    if (!item) return <span className="alert-title">{children}</span>;
    return (
        <Link className="alert-title pg-cover" href={itemHref(item.kind, item.name)} data-row>
            {children}
        </Link>
    );
}

/** The card Discord shows: the title, the description, then each field as a label and its value. */
function CardBody({ alert, card }: { alert: Alert; card: AlertCard }) {
    return (
        <>
            <AlertTitle itemKey={alert.item_key}>{card.title}</AlertTitle>
            {card.description.trim() ? <Markdown text={card.description} /> : null}
            {card.fields.length > 0 ? (
                <KeyValue>
                    {card.fields.map((field, index) => (
                        <KeyValueRow key={index} label={field.name}>
                            <FieldValue field={field} />
                        </KeyValueRow>
                    ))}
                </KeyValue>
            ) : null}
        </>
    );
}

function FieldValue({ field }: { field: AlertField }) {
    return (
        <>
            {field.value.map((part, index) => (
                <FieldPart key={index} part={part} />
            ))}
            {field.dashboard ? (
                <>
                    {" · "}
                    <Link className="link" href={field.dashboard.path}>
                        {field.dashboard.label} →
                    </Link>
                </>
            ) : null}
        </>
    );
}

function FieldPart({ part }: { part: AlertPart }) {
    switch (part.type) {
        case "text":
            return <>{part.text}</>;
        case "code":
            return <CodeText look="chip">{part.text}</CodeText>;
        case "link":
            return (
                <a className="link" href={part.url} target="_blank" rel="noreferrer noopener" title={part.url}>
                    {part.label} <IconExternalLink className="inline-icon" size={11} />
                </a>
            );
        case "time":
            return <RelativeTime at={part.at} />;
    }
}

/** An alert from before cards, as an event: the item, the run at that moment, why, and since when. */
function EventBody({ alert, parsed, items }: { alert: Alert; parsed: Parsed; items: ItemSummary[] }) {
    const item = parseItemKey(alert.item_key);
    const current = item ? items.find((entry) => entry.kind === item.kind && entry.name === item.name) : undefined;
    const notice = noticeUrl(parsed.reason);
    // The alert's own "last successful copy", else the item's as it stands now.
    const lastCopy = parsed.lastCopy ?? (current ? (current.last_success_at ?? "never") : null);
    return (
        <>
            <AlertTitle itemKey={alert.item_key}>{item ? item.name : "mirrorwatch"}</AlertTitle>
            <MetaRow className="muted">
                {parsed.failures !== null ? <span>{failureRun(parsed.failures)} then</span> : null}
                {parsed.reason ? (
                    <span>
                        <ReasonText text={parsed.reason} notice={false} />
                    </span>
                ) : null}
                {lastCopy === "never" ? <span>never copied</span> : lastCopy ? <RelativeTime at={lastCopy} prefix="since last copy" /> : null}
                {notice ? (
                    <a className="link" href={notice} target="_blank" rel="noreferrer noopener" title={notice}>
                        Notice <IconExternalLink className="inline-icon" size={11} />
                    </a>
                ) : null}
            </MetaRow>
        </>
    );
}

/** A takedown's notice, from "Reason: dmca. Notice: https://…". */
function noticeUrl(reason: string) {
    return /Notice:\s*(https?:\/\/\S+?)\.?$/i.exec(reason.trim())?.[1] ?? null;
}
