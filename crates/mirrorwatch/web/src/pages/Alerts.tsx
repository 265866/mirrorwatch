import type { Alert } from "../api/types";
import { Page } from "../components/Shell";
import { LinkedText, Pill, Section } from "../components/ui";
import { formatAgo, formatDateTime } from "../lib/format";
import { Link } from "../lib/router";
import { itemHref } from "../lib/status";
import { useApi, useNow } from "../lib/useApi";

/** `github:owner/name` as its item page, or null for an alert about the service, such as disk. */
function itemLink(key: string | null) {
    if (!key) return null;
    const match = /^(github|huggingface):(.+)$/.exec(key);
    if (!match?.[1] || !match[2]) return null;
    return { href: itemHref(match[1] as "github" | "huggingface", match[2]), name: match[2] };
}

export function AlertsPage() {
    const alerts = useApi<Alert[]>("/api/alerts", 60_000);
    const now = useNow();
    return (
        <Page title="Alerts" updatedAt={alerts.updatedAt} refreshing={alerts.loading} onRefresh={alerts.reload}>
            <Section
                title="Alerts"
                caption={alerts.data ? `${alerts.data.length}` : undefined}
                loading={alerts.loading}
                error={alerts.error}
                onRetry={alerts.reload}
            >
                {alerts.data ? (
                    alerts.data.length === 0 ? (
                        <p className="empty">No alerts</p>
                    ) : (
                        <div className="table-scroll">
                            <table className="table">
                                <thead>
                                    <tr>
                                        <th scope="col">When</th>
                                        <th scope="col">Item</th>
                                        <th scope="col">Message</th>
                                        <th scope="col">Discord</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {alerts.data.map((alert) => {
                                        const link = itemLink(alert.item_key);
                                        return (
                                            <tr key={alert.id}>
                                                <td className="muted" title={formatDateTime(alert.created_at)}>
                                                    {formatAgo(alert.created_at, now)}
                                                </td>
                                                <td>{link ? <Link className="link" href={link.href}>{link.name}</Link> : <span className="faint">service</span>}</td>
                                                <td className="message">
                                                    <LinkedText text={alert.message.replace(/\*\*/g, "")} />
                                                </td>
                                                <td>
                                                    {alert.delivered_at ? (
                                                        <span className="faint" title={formatDateTime(alert.delivered_at)}>
                                                            sent
                                                        </span>
                                                    ) : (
                                                        <Pill tone="warning">Pending</Pill>
                                                    )}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )
                ) : null}
            </Section>
        </Page>
    );
}
