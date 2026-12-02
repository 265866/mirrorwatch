import { useEffect, useState } from "react";
import type { Alert } from "../api/types";
import { IconExternal } from "../components/icons";
import { Page } from "../components/Shell";
import type { ItemSummary } from "../api/types";
import { cleanError, ReasonText } from "../components/StateReason";
import { Empty, ErrorState, Meta, Pill, SkeletonList, useTimeLabels, When } from "../components/ui";
import { alertsSeenAt, markAlertsSeen, refreshAlerts, useAlerts } from "../lib/alertsStore";
import { useOverview } from "../lib/overviewStore";
import { Link } from "../lib/router";
import { failureRun, itemHref, parseItemKey, type Tone } from "../lib/status";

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
 * The service sends alerts as Discord text, such as `**github:a/b** was taken down. Reason: …\nLast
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
    const items = useOverview().data?.items ?? [];
    // What was read before this visit. Newer alerts stay marked until the next visit or Mark all read;
    // the sidebar badge clears as soon as the page shows them.
    const [readUntil, setReadUntil] = useState(alertsSeenAt);
    useEffect(() => {
        if (list) markAlertsSeen();
    }, [list]);
    const unread = list?.filter((alert) => Date.parse(alert.created_at) > readUntil).length ?? 0;
    const time = useTimeLabels((list ?? []).map((alert) => alert.created_at));
    return (
        <Page title="Alerts" updatedAt={alerts.updatedAt} refreshing={alerts.loading} onRefresh={() => void refreshAlerts()}>
            <div className="page-title-row">
                <h1 className="page-title" tabIndex={-1}>
                    Alerts {list ? <span className="count">{list.length}</span> : null}
                </h1>
                {unread > 0 ? (
                    <button type="button" className="btn sm" onClick={() => setReadUntil(Math.max(readUntil, ...(list ?? []).map((alert) => Date.parse(alert.created_at))))}>
                        Mark all read
                    </button>
                ) : null}
            </div>
            {alerts.error && !list ? (
                <ErrorState message={alerts.error} onRetry={() => void refreshAlerts()} />
            ) : !list ? (
                <div className="list">
                    <SkeletonList rows={6} />
                </div>
            ) : list.length === 0 ? (
                <Empty>No alerts yet</Empty>
            ) : (
                <ul className="list alert-list" aria-label="Alerts">
                    {list.map((alert) => (
                        <AlertRow key={alert.id} alert={alert} unread={Date.parse(alert.created_at) > readUntil} items={items} when={time.label(alert.created_at)} whenTitle={time.tooltip(alert.created_at)} />
                    ))}
                </ul>
            )}
        </Page>
    );
}

/**
 * One alert as an event: what happened and when, then the item, the run at that moment, why, and
 * since when. The whole row opens the item; a takedown links its notice. An unread row has a dot
 * in the left gutter, a semibold name and a faint tint.
 */
function AlertRow({ alert, unread, items, when, whenTitle }: { alert: Alert; unread: boolean; items: ItemSummary[]; when: string; whenTitle: string }) {
    const item = parseItemKey(alert.item_key);
    const parsed = parseAlert(alert);
    const current = item ? items.find((entry) => entry.kind === item.kind && entry.name === item.name) : undefined;
    const notice = noticeUrl(parsed.reason);
    // The alert's own "last successful copy", else the item's as it stands now.
    const lastCopy = parsed.lastCopy ?? (current ? (current.last_success_at ?? "never") : null);
    const since = lastCopy === "never" ? "never copied" : lastCopy ? <When at={lastCopy} prefix="since last copy " /> : null;
    return (
        <li className={unread ? "alert unread" : "alert"}>
            {unread ? <span className="unread-dot" aria-hidden="true" /> : null}
            <div className="alert-body">
                <div className="alert-line">
                    <Pill tone={parsed.tone}>{parsed.label}</Pill>
                    <time className="alert-when" dateTime={alert.created_at} title={whenTitle}>
                        {when}
                    </time>
                    {unread ? <span className="visually-hidden">unread</span> : null}
                    {alert.delivered_at ? null : (
                        <span className="tone-warning alert-pending" title="Discord hasn't confirmed this one yet">
                            not sent yet
                        </span>
                    )}
                    {notice ? (
                        <a className="link alert-action" href={notice} target="_blank" rel="noreferrer noopener" title={notice}>
                            Notice
                            <IconExternal size={11} />
                        </a>
                    ) : null}
                </div>
                <div className="alert-line">
                    {item ? (
                        <Link className="alert-item row-link" href={itemHref(item.kind, item.name)} data-row>
                            <span className="alert-item-name">{item.name}</span>
                        </Link>
                    ) : (
                        <span className="alert-item">mirrorwatch</span>
                    )}
                    <Meta className="alert-reason">
                        {parsed.failures !== null ? <span>{failureRun(parsed.failures)} then</span> : null}
                        {parsed.reason ? (
                            <span className="alert-reason-text" title={parsed.reason}>
                                <span className="clip">
                                    <ReasonText text={parsed.reason} notice={false} />
                                </span>
                            </span>
                        ) : null}
                        {since ? <span className="faint">{since}</span> : null}
                    </Meta>
                </div>
            </div>
        </li>
    );
}

/** A takedown's notice, from "Reason: dmca. Notice: https://…". */
function noticeUrl(reason: string) {
    return /Notice:\s*(https?:\/\/\S+?)\.?$/i.exec(reason.trim())?.[1] ?? null;
}
