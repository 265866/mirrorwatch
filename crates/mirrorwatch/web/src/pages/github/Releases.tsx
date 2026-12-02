import { blobUrl } from "../../api/client";
import { IconDownload } from "../../components/icons";
import { Section, Tag } from "../../components/ui";
import { formatBytes, formatDate, formatDateTime, formatSaving } from "../../lib/format";
import type { GithubDetail } from "../Item";

export function ReleasesTab({ item }: { item: GithubDetail }) {
    if (item.releases.length === 0) {
        return <p className="card empty">{item.releases_kept ? "No releases" : "Releases not kept"}</p>;
    }
    return (
        <>
            {item.releases.map((release) => (
                <Section key={release.id} title={release.name || release.tag_name} card>
                    <div className="release-head">
                        <span className="mono">{release.tag_name}</span>
                        {release.prerelease ? <Tag tone="warning">pre-release</Tag> : null}
                        {release.draft ? <Tag tone="info">draft</Tag> : null}
                        {release.published_at ? (
                            <span className="when" title={formatDateTime(release.published_at)}>
                                {formatDate(release.published_at)}
                            </span>
                        ) : null}
                    </div>
                    {release.body ? <div className="release-body">{release.body}</div> : null}
                    <div className="release-assets table-scroll">
                        {release.assets.length === 0 ? (
                            <p className="empty">No assets</p>
                        ) : (
                            <table className="table files">
                                <colgroup>
                                    <col />
                                    <col className="col-size" />
                                    <col className="col-size" />
                                    <col className="col-zstd" />
                                    <col className="col-actions" />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th scope="col">Asset</th>
                                        <th scope="col" className="numeric">
                                            Size
                                        </th>
                                        <th scope="col" className="numeric hide-narrow">
                                            Stored
                                        </th>
                                        <th scope="col" className="hide-narrow">
                                            zstd
                                        </th>
                                        <th scope="col">
                                            <span className="visually-hidden">Download</span>
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {release.assets.map((asset) => {
                                        const saving = formatSaving(asset.size, asset.stored_size, asset.compressed);
                                        return (
                                            <tr key={asset.id}>
                                                <td className="wrap" title={`sha256 ${asset.sha256}`}>
                                                    {asset.name}
                                                </td>
                                                <td className="numeric">{formatBytes(asset.size)}</td>
                                                <td className="numeric hide-narrow muted">{formatBytes(asset.stored_size)}</td>
                                                <td className="hide-narrow">
                                                    {saving ? <span className="tone-ok">{saving}</span> : <span className="faint">as is</span>}
                                                </td>
                                                <td className="numeric">
                                                    <a className="download" href={blobUrl(asset.sha256, asset.name)} download={asset.name}>
                                                        <IconDownload size={13} />
                                                        <span className="visually-hidden">Download {asset.name}</span>
                                                    </a>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    </div>
                </Section>
            ))}
        </>
    );
}
