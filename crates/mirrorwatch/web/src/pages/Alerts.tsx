import type { Alert } from "../api/types";
import { Page } from "../components/Shell";
import { Empty, ErrorState, KindIcon, LinkedText, SkeletonList, StatusIcon, When } from "../components/ui";
import { formatFull, formatWhen } from "../lib/format";
import { Link } from "../lib/router";
import { itemHref, parseItemKey, type Tone } from "../lib/status";
import { useApi, useNow } from "../lib/useApi";

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;

/** What kind of alert this is, from its wording: the service sends text, not a type. */
function alertTone(message: string): Tone {
    const text = message.toLowerCase();
    if (text.includes("taken down")) return "danger";
    if (text.includes("is gone") || text.includes("deleted")) return "gone";
    if (text.includes("back") || text.includes("returned") || text.includes("is up")) return "ok";
    if (text.includes("fail") || text.includes("disk") || text.includes("error")) return "warning";
    return "neutral";
}

/** The message without the leading `**kind:owner/name**`, which the row already shows as a link. */
function messageBody(alert: Alert) {
    let text = alert.message;
    if (alert.item_key) text = text.replace(`**${alert.item_key}** `, "");
    text = text.replace(/\*\*/g, "");
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function MessageText({ text }: { text: string }) {
    const now = useNow();
    const parts = text.split(ISO);
    const times = text.match(ISO) ?? [];
    return (
        <>
            {parts.map((part, index) => (
                <span key={index}>
                    <LinkedText text={part} />
                    {times[index] ? (
                        <time dateTime={times[index]} title={formatFull(times[index])}>
                            {formatWhen(times[index], now)}
                        </time>
                    ) : null}
                </span>
            ))}
        </>
    );
}

export function AlertsPage() {
    const alerts = useApi<Alert[]>("/api/alerts", 60_000);
    const list = alerts.data;
    return (
        <Page title="Alerts" updatedAt={alerts.updatedAt} refreshing={alerts.loading} onRefresh={alerts.reload}>
            <h1 className="page-title">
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
                    {list.map((alert) => {
                        const item = parseItemKey(alert.item_key);
                        return (
                            <li className="alert" key={alert.id}>
                                <StatusIcon tone={alertTone(alert.message)} size={16} />
                                <div className="alert-body">
                                    <div className="alert-head">
                                        {item ? (
                                            <Link className="alert-item" href={itemHref(item.kind, item.name)}>
                                                <KindIcon kind={item.kind} size={14} />
                                                {item.name}
                                            </Link>
                                        ) : (
                                            <span className="alert-item">mirrorwatch</span>
                                        )}
                                        <span className="alert-when">
                                            <When at={alert.created_at} />
                                        </span>
                                        <span className={alert.delivered_at ? "alert-delivery faint" : "alert-delivery tone-warning"}>
                                            {alert.delivered_at ? (
                                                <span title={`Sent to Discord ${formatFull(alert.delivered_at)}`}>sent</span>
                                            ) : (
                                                "pending"
                                            )}
                                        </span>
                                    </div>
                                    <p className="alert-message">
                                        <MessageText text={messageBody(alert)} />
                                    </p>
                                </div>
                            </li>
                        );
                    })}
                </ul>
            )}
        </Page>
    );
}
