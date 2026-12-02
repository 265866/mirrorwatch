import { useEffect, useState, type ReactNode } from "react";
import type { Alert } from "../api/types";
import { Page } from "../components/Shell";
import { ReasonText } from "../components/StateReason";
import { Empty, ErrorState, Meta, Pill, SkeletonList, StatusIcon, When } from "../components/ui";
import { alertsSeenAt, markAlertsSeen, refreshAlerts, useAlerts } from "../lib/alertsStore";
import { Link } from "../lib/router";
import { itemHref, KIND_LABEL, parseItemKey, type Tone } from "../lib/status";

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/;

interface Parsed {
    /** The item's status when the alert was sent, worded as the Overview's badge: "Failing ×3". */
    label: string;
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
    if (match) return { label: "Taken down", tone: "danger", reason: after(match) || "Taken down upstream", lastCopy };
    match = /^is gone:?\s*/i.exec(first);
    if (match) return { label: "Gone", tone: "gone", reason: "Deleted upstream", lastCopy };
    match = /^failed (\d+) checks? in a row\.\s*(?:Last error:\s*)?/i.exec(first);
    if (match) return { label: `Failing ×${match[1]}`, tone: "warning", reason: after(match) || "The last check failed", lastCopy };
    match = /^(?:is )?back(?: up)?[.:]?\s*/i.exec(first);
    if (match) return { label: "Up", tone: "ok", reason: after(match) || "Back up", lastCopy };
    const lower = text.toLowerCase();
    return {
        label: lower.includes("disk") ? "Disk low" : "Notice",
        tone: lower.includes("disk") || lower.includes("fail") ? "warning" : "neutral",
        reason: `${first} ${rest}`.trim(),
        lastCopy,
    };
}

export function AlertsPage() {
    const alerts = useAlerts();
    const list = alerts.data;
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
                            <AlertRow key={alert.id} alert={alert} fresh={label === "New"} />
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

/** One alert: the item and its status at the time, then the reason and when. The row opens the item. */
function AlertRow({ alert, fresh }: { alert: Alert; fresh: boolean }) {
    const item = parseItemKey(alert.item_key);
    const parsed = parseAlert(alert);
    return (
        <li className={fresh ? "alert fresh" : "alert"}>
            <StatusIcon tone={parsed.tone} size={16} />
            <div className="alert-body">
                <div className="alert-line">
                    {fresh ? <span className="unread-dot" role="img" aria-label="New" title="New since your last visit" /> : null}
                    {item ? (
                        <Link className="alert-item row-link" href={itemHref(item.kind, item.name)} data-row>
                            {item.name}
                        </Link>
                    ) : (
                        <span className="alert-item">mirrorwatch</span>
                    )}
                    <Pill tone={parsed.tone} title="The status when the alert was sent">
                        {parsed.label}
                    </Pill>
                    {alert.delivered_at ? null : (
                        <span className="tone-warning alert-pending" title="Discord hasn't confirmed this one yet">
                            not sent yet
                        </span>
                    )}
                    <span className="alert-when">
                        <When at={alert.created_at} />
                    </span>
                </div>
                <div className="alert-line">
                    <Meta className="alert-reason">
                        {item ? <span className="faint hide-phone">{KIND_LABEL[item.kind]}</span> : null}
                        <span className="alert-reason-text" title={parsed.reason}>
                            <span className="clip">
                                <ReasonText text={parsed.reason} />
                            </span>
                        </span>
                        {parsed.lastCopy ? (
                            <span className="faint">last copy {parsed.lastCopy === "never" ? "never" : <When at={parsed.lastCopy} />}</span>
                        ) : null}
                    </Meta>
                </div>
            </div>
        </li>
    );
}
