import { useEffect, useState, type ReactNode } from "react";
import type { Alert } from "../api/types";
import { Page } from "../components/Shell";
import type { ItemSummary } from "../api/types";
import { cleanError, ReasonText } from "../components/StateReason";
import { Empty, ErrorState, Meta, Pill, SkeletonList, When } from "../components/ui";
import { alertsSeenAt, markAlertsSeen, refreshAlerts, useAlerts } from "../lib/alertsStore";
import { useOverview } from "../lib/overviewStore";
import { Link } from "../lib/router";
import { itemHref, KIND_LABEL, parseItemKey, type Tone } from "../lib/status";

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/;

/** 1st, 2nd, 3rd, 4th, 11th, 21st. */
function ordinal(count: number) {
    const tens = count % 100;
    const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][count % 10] ?? "th");
    return `${count}${suffix}`;
}

interface Parsed {
    /** What happened, as an event: "Taken down", "3rd failure in a row". */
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
    if (match) return { label: "Gone", failures: null, tone: "gone", reason: "Deleted upstream", lastCopy };
    match = /^failed (\d+) checks? in a row\.\s*(?:Last error:\s*)?/i.exec(first);
    if (match) {
        const failures = Number(match[1]);
        const reason = after(match);
        return { label: `${ordinal(failures)} failure in a row`, failures, tone: "warning", reason: reason ? cleanError(reason, alert.item_key?.split(":")[1] ?? "") : "The check failed", lastCopy };
    }
    match = /^(?:is )?back(?: up)?[.:]?\s*/i.exec(first);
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
    // What was seen before this visit; alerts after it stay under New until the next visit.
    const [baseline] = useState(alertsSeenAt);
    useEffect(() => {
        if (list) markAlertsSeen();
    }, [list]);
    const fresh = list?.filter((alert) => Date.parse(alert.created_at) > baseline) ?? [];
    const earlier = list?.filter((alert) => Date.parse(alert.created_at) <= baseline) ?? [];
    const groups: [string, Alert[]][] = [
        ["New", fresh],
        ["Earlier", earlier],
    ];
    const shown = groups.filter(([, group]) => group.length > 0);
    return (
        <Page title="Alerts" width="medium" updatedAt={alerts.updatedAt} refreshing={alerts.loading} onRefresh={() => void refreshAlerts()}>
            <h1 className="page-title" tabIndex={-1}>
                Alerts {list ? <span className="count">{list.length}</span> : null}
            </h1>
            {alerts.error && !list ? (
                <ErrorState message={alerts.error} onRetry={() => void refreshAlerts()} />
            ) : !list ? (
                <div className="list">
                    <SkeletonList rows={6} />
                </div>
            ) : list.length === 0 ? (
                <Empty>No alerts yet</Empty>
            ) : (
                shown.map(([label, group]) => (
                    <AlertGroup key={label} label={shown.length > 1 ? label : null}>
                        {group.map((alert) => (
                            <AlertRow key={alert.id} alert={alert} fresh={label === "New"} items={items} />
                        ))}
                    </AlertGroup>
                ))
            )}
        </Page>
    );
}

function AlertGroup({ label, children }: { label: string | null; children: ReactNode }) {
    return (
        <section className="alert-group" aria-label={label ?? "Alerts"}>
            {label ? <h2 className="section-title">{label}</h2> : null}
            <ul className="list alert-list">{children}</ul>
        </section>
    );
}

/** One alert: the item, what happened (the one status signal), why and when. The row opens the item. Unread rows carry a blue edge. */
function AlertRow({ alert, fresh, items }: { alert: Alert; fresh: boolean; items: ItemSummary[] }) {
    const item = parseItemKey(alert.item_key);
    const parsed = parseAlert(alert);
    const current = item ? items.find((entry) => entry.kind === item.kind && entry.name === item.name) : undefined;
    const stillFailing = parsed.failures !== null && current && current.consecutive_failures > parsed.failures ? current.consecutive_failures : null;
    const when = (
        <span className="alert-when">
            <When at={alert.created_at} />
        </span>
    );
    return (
        <li className={fresh ? "alert fresh" : "alert"}>
            <div className="alert-body">
                <div className="alert-line">
                    {item ? (
                        <Link className="alert-item row-link" href={itemHref(item.kind, item.name)} data-row>
                            {item.name}
                        </Link>
                    ) : (
                        <span className="alert-item">mirrorwatch</span>
                    )}
                    <Pill tone={parsed.tone}>{parsed.label}</Pill>
                    {stillFailing ? <span className="faint alert-now" title="Failures in a row as of the last check">now ×{stillFailing}</span> : null}
                    {fresh ? <span className="visually-hidden">new</span> : null}
                    {alert.delivered_at ? null : (
                        <span className="tone-warning alert-pending" title="Discord hasn't confirmed this one yet">
                            not sent yet
                        </span>
                    )}
                    <span className="hide-phone alert-when-wide">{when}</span>
                </div>
                <Meta className="alert-reason">
                    <span className="phone-inline">{when}</span>
                    {item ? <span className="faint hide-phone">{KIND_LABEL[item.kind]}</span> : null}
                    {parsed.reason ? (
                        <span className="alert-reason-text" title={parsed.reason}>
                            <span className="clip">
                                <ReasonText text={parsed.reason} />
                            </span>
                        </span>
                    ) : null}
                    {parsed.lastCopy ? <span className="faint">last copy {parsed.lastCopy === "never" ? "never" : <When at={parsed.lastCopy} />}</span> : null}
                </Meta>
            </div>
        </li>
    );
}
