import type { Alert } from "../api/types";
import { Page } from "../components/Shell";
import { Empty, ErrorState, LinkedText, Meta, SkeletonList, StatusIcon, When } from "../components/ui";
import { Link } from "../lib/router";
import { itemHref, KIND_LABEL, parseItemKey, type Tone } from "../lib/status";
import { useApi } from "../lib/useApi";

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
    const lastCopy = lastLine ? (ISO.exec(lastLine)?.[0] ?? "never") : null;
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
        if (label === "Failing" && match[1]) reason = `${reason} · ${match[1]} in a row`;
        return { label, tone, reason, lastCopy };
    }
    const lower = text.toLowerCase();
    const tone: Tone = lower.includes("disk") || lower.includes("fail") ? "warning" : "neutral";
    return { label: lower.includes("disk") ? "Disk" : "Notice", tone, reason: `${first} ${rest}`.trim(), lastCopy };
}

export function AlertsPage() {
    const alerts = useApi<Alert[]>("/api/alerts", 60_000);
    const list = alerts.data;
    return (
        <Page title="Alerts" updatedAt={alerts.updatedAt} refreshing={alerts.loading} onRefresh={alerts.reload}>
            <h1 className="page-title" tabIndex={-1}>
                Alerts {list ? <span className="count">{list.length}</span> : null}
            </h1>
            {alerts.error && !list ? (
                <ErrorState message={alerts.error} status={alerts.errorStatus} onRetry={alerts.reload} />
            ) : !list ? (
                <div className="list">
                    <SkeletonList rows={6} />
                </div>
            ) : list.length === 0 ? (
                <Empty>No alerts yet</Empty>
            ) : (
                <ul className="list alert-list">
                    {list.map((alert) => (
                        <AlertRow key={alert.id} alert={alert} />
                    ))}
                </ul>
            )}
        </Page>
    );
}

function AlertRow({ alert }: { alert: Alert }) {
    const item = parseItemKey(alert.item_key);
    const parsed = parseAlert(alert);
    return (
        <li className="alert">
            <StatusIcon tone={parsed.tone} size={16} />
            <div className="alert-body">
                <Meta className="alert-meta">
                    <span className={`tone-${parsed.tone} strong`}>{parsed.label}</span>
                    {item ? <span>{KIND_LABEL[item.kind]}</span> : null}
                    <When at={alert.created_at} />
                    {alert.delivered_at ? null : (
                        <span className="tone-warning" title="Discord hasn't confirmed this one yet">
                            not sent yet
                        </span>
                    )}
                </Meta>
                {item ? (
                    <Link className="alert-item" href={itemHref(item.kind, item.name)}>
                        {item.name}
                    </Link>
                ) : (
                    <span className="alert-item">mirrorwatch</span>
                )}
                {parsed.reason || parsed.lastCopy ? (
                    <Meta className="alert-reason">
                        {parsed.reason ? (
                            <span className="alert-reason-text">
                                <LinkedText text={parsed.reason} />
                            </span>
                        ) : null}
                        {parsed.lastCopy ? (
                            <span className="faint">
                                last copy{" "}
                                {parsed.lastCopy === "never" ? "never" : <When at={parsed.lastCopy} />}
                            </span>
                        ) : null}
                    </Meta>
                ) : null}
            </div>
        </li>
    );
}
