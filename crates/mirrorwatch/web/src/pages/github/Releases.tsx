import { Badge, Card, EmptyState, IconDownload, LinkButton, LineClamp, List, RelativeTime } from "pergola";
import { blobUrl, releaseArchiveUrl } from "../../api/client";
import type { Release } from "../../api/types";
import { InlineFile, setOpenPanel, useEscapeToClose } from "../../components/InlineViewer";
import { Markdown } from "../../components/Markdown";
import { StoredFileRow } from "../../components/StoredFileRow";
import { Link, useLocation } from "../../lib/router";
import { itemHref } from "../../lib/status";
import type { GithubDetail } from "../Item";

/** Release files whose text the inline viewer shows: checksums, notes, signatures. Any other file shows its facts. */
const TEXT_ASSET = /(\.(txt|md|json|ya?ml|toml|asc|sig|sha(1|256|512)|sum|csv)$)|SUMS/i;
const TEXT_OPEN_MAX = 1_000_000;

/** The open release file is in the URL, `?asset=<id>`, so Back closes it, as on a model. */
function setOpenAsset(id: number | null) {
    setOpenPanel("asset", { asset: id === null ? null : String(id) });
}

function closeAsset() {
    setOpenAsset(null);
}

export function ReleasesTab({ item }: { item: GithubDetail }) {
    const { params } = useLocation();
    const openAsset = Number(params.get("asset") ?? NaN);
    useEscapeToClose(!Number.isNaN(openAsset), closeAsset);
    if (item.releases.length === 0) return <EmptyState title={item.releases_kept ? "No releases" : "Releases are off for this repository"} />;
    return (
        <div className="stack">
            {item.releases.map((release, index) => (
                <ReleaseCard key={release.id} name={item.name} release={release} latest={index === 0 && !release.prerelease && !release.draft} openAsset={openAsset} />
            ))}
        </div>
    );
}

/** The release's name, unless it only repeats the tag, such as "nesbox v0.17.0" for v0.17.0. */
function extraName(release: Release) {
    const name = release.name?.trim();
    if (!name || name === release.tag_name || name.endsWith(` ${release.tag_name}`)) return null;
    return name;
}

function ReleaseCard({ name: repo, release, latest, openAsset }: { name: string; release: Release; latest: boolean; openAsset: number }) {
    const name = extraName(release);
    const files = release.assets.length > 0;
    return (
        <Card
            as="article"
            padding="none"
            title={
                <Link className="link mono" href={`${itemHref("github", repo)}?ref=${encodeURIComponent(`refs/tags/${release.tag_name}`)}`} title={`The code at ${release.tag_name}`}>
                    {release.tag_name}
                </Link>
            }
            subtitle={name}
            end={
                <>
                    {latest ? <Badge>latest</Badge> : null}
                    {release.prerelease ? <Badge>pre-release</Badge> : null}
                    {release.draft ? <Badge>draft</Badge> : null}
                    {release.published_at ? <RelativeTime className="muted" at={release.published_at} titlePrefix="Published" /> : null}
                    {files ? (
                        <LinkButton size="sm" icon={<IconDownload size={14} />} href={releaseArchiveUrl(repo, release.id)} download title={`Every file of ${release.tag_name} in one .tar`}>
                            All files (.tar)
                        </LinkButton>
                    ) : null}
                </>
            }
        >
            {release.body?.trim() ? (
                <div className="release-notes">
                    <LineClamp lines={4}>
                        <Markdown text={release.body.trim()} />
                    </LineClamp>
                </div>
            ) : null}
            {files ? (
                <List label={`Files of ${release.tag_name}`}>
                    {release.assets.map((asset) => {
                        const textual = TEXT_ASSET.test(asset.name);
                        const text = textual && asset.size <= TEXT_OPEN_MAX;
                        return (
                            <StoredFileRow key={asset.id} name={asset.name} file={asset} href={blobUrl(asset.sha256, asset.name)} open={asset.id === openAsset} onOpenChange={(open) => setOpenAsset(open ? asset.id : null)} text={text}>
                                <InlineFile name={asset.name} file={asset} text={text} tooLarge={textual} onClose={closeAsset} />
                            </StoredFileRow>
                        );
                    })}
                </List>
            ) : (
                <EmptyState look="line" title="No files" />
            )}
        </Card>
    );
}
