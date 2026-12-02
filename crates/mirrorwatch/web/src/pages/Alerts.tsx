import { useEffect } from "react";
import type { Alert } from "../api/types";
import { Page } from "../components/Shell";
import { Badge, Empty, ErrorState, LinkedText, SkeletonList, StatusIcon, When } from "../components/ui";
import { markAlertsSeen, refreshAlerts, useAlerts } from "../lib/alertsStore";
import { formatWhen } from "../lib/format";
import { Link } from "../lib/router";
import { itemHref, KIND_LABEL, parseItemKey, type Tone } from "../lib/status";
import { useNow } from "../lib/useApi";

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/;

interface Parsed {
    label: string;
    tone: Tone;
    /** The reason, without the sentence that the label already says. */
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
    const lastIso = lastLine ? ISO.exec(lastLine)?.[0] : undefined;
    const lastCopy = lastLine ? (lastIso ? formatWhen(lastIso, Date.now()) : "never") : null;
    const rest = restLines.filter((line) => line !== lastLine).join(" ");
    const known: [RegExp, string, Tone][] = [
        [/^was taken down\.\s*/i, "Taken down", "danger"],
        [/^is gone:?\s*/i, "Gone", "gone"],
        [/^failed (\d+) checks? in a row\.\s*(?:Last error:\s*)?/i, "Failing", "warning"],
        [/^(?:is )?back(?: up)?[.:]?\s*/i, "Back up", "ok"],
        [/^was force-pushed[.:]?\s*/i, "Force-pushed", "warning"],
    ];
    for (const [pattern, label, tone] of known) {
        const match = pattern.exec(first);
        if (!match) continue;
        let reason = `${first.slice(match[0].length)} ${rest}`.trim();
        if (label === "Gone" && /doesn't exist/.test(reason)) reason = "Not found upstream: deleted, made private or renamed";
        if (label === "Failing" && match[1]) reason = `${reason} · ${match[1]} failures in a row at the time`;
        return { label, tone, reason, lastCopy };
    }
    const lower = text.toLowerCase();
    const tone: Tone = lower.includes("disk") || lower.includes("fail") ? "warning" : "neutral";
    return { label: lower.includes("disk") ? "Disk" : "Notice", tone, reason: `${first} ${rest}`.trim(), lastCopy };
}

export function AlertsPage() {
    const alerts = useAlerts();
    const list = alerts.data;
    const now = useNow();
    useEffect(() => {
        if (list) markAlertsSeen();
    }, [list]);
    const startOfToday = new Date(now).setHours(0, 0, 0, 0);
    const today = list?.filter((alert) => Date.parse(alert.created_at) >= startOfToday) ?? [];
    const earlier = list?.filter((alert) => Date.parse(alert.created_at) < startOfToday) ?? [];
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
                <>
                    {[
                        ["Today", today],
                        ["Earlier", earlier],
                    ].map(([label, group]) =>
                        typeof label === "string" && Array.isArray(group) && group.length > 0 ? (
                            <section key={label} className="alert-group" aria-label={label}>
                                <h2 className="section-title">{label}</h2>
                                <ul className="list alert-list">
                                    {group.map((alert) => (
                                        <AlertRow key={alert.id} alert={alert} />
                                    ))}
                                </ul>
                            </section>
                        ) : null,
                    )}
                </>
            )}
        </Page>
    );
}

/** One alert: the item leads, its status at the time and when, then the reason on one line. The row opens the item. */
function AlertRow({ alert }: { alert: Alert }) {
    const item = parseItemKey(alert.item_key);
    const parsed = parseAlert(alert);
    const reason = [parsed.reason, parsed.lastCopy ? `last copy ${parsed.lastCopy}` : null].filter(Boolean).join(" · ");
    return (
        <li className="alert">
            <StatusIcon tone={parsed.tone} size={16} />
            <div className="alert-body">
                <div className="alert-line">
                    {item ? (
                        <Link className="alert-item row-link" href={itemHref(item.kind, item.name)} data-row>
                            {item.name}
                        </Link>
                    ) : (
                        <span className="alert-item">mirrorwatch</span>
                    )}
                    <Badge tone={parsed.tone}>{parsed.label}</Badge>
                    {alert.delivered_at ? null : (
                        <span className="tone-warning alert-pending" title="Discord hasn't confirmed this one yet">
                            not sent yet
                        </span>
                    )}
                </div>
                <div className="alert-line">
                    <p className="alert-reason" title={reason}>
                        {item ? <span className="faint">{KIND_LABEL[item.kind]} · </span> : null}
                        <LinkedText text={reason} />
                    </p>
                    <span className="alert-when">
                        <When at={alert.created_at} />
                    </span>
                </div>
            </div>
        </li>
    );
}
