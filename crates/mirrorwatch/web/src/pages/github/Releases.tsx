import { useLayoutEffect, useRef, useState } from "react";
import { blobUrl, releaseArchiveUrl } from "../../api/client";
import type { Release } from "../../api/types";
import { DownloadRow } from "../../components/DownloadRow";
import { InlineFacts, InlineText, setOpenPanel, useEscapeToClose } from "../../components/InlineViewer";
import { Markdown } from "../../components/Markdown";
import { IconDownload } from "../../components/icons";
import { Badge, Empty } from "../../components/ui";
import { formatFull, formatWhen } from "../../lib/format";
import { Link, useLocation } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { useNow } from "../../lib/useApi";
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
    if (item.releases.length === 0) return <Empty>{item.releases_kept ? "No releases" : "Releases are off for this repository"}</Empty>;
    return (
        <div className="releases">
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
    const now = useNow();
    const name = extraName(release);
    const codeHref = `${itemHref("github", repo)}?ref=${encodeURIComponent(`refs/tags/${release.tag_name}`)}`;
    return (
        <article className="card release">
            <header className="release-head">
                <h3 className="release-tag mono">
                    <Link href={codeHref} title={`The code at ${release.tag_name}`}>
                        {release.tag_name}
                    </Link>
                </h3>
                {name ? <span className="release-name">{name}</span> : null}
                {latest ? <Badge>latest</Badge> : null}
                {release.prerelease ? <Badge>pre-release</Badge> : null}
                {release.draft ? <Badge>draft</Badge> : null}
                {release.published_at ? (
                    <time className="release-date" dateTime={release.published_at} title={formatFull(release.published_at)}>
                        {formatWhen(release.published_at, now)}
                    </time>
                ) : null}
                {release.assets.length > 0 ? (
                    <a className="btn sm release-archive" href={releaseArchiveUrl(repo, release.id)} download title={`Every file of ${release.tag_name} in one .tar`}>
                        <IconDownload size={14} />
                        <span>
                            All files<span className="hide-phone"> (.tar)</span>
                        </span>
                    </a>
                ) : null}
            </header>
            {release.body?.trim() ? <Notes text={release.body.trim()} /> : null}
            {release.assets.length === 0 ? (
                <p className="empty">No files</p>
            ) : (
                <div className="download-list">
                    {release.assets.map((asset) => {
                        const showing = asset.id === openAsset;
                        const textual = TEXT_ASSET.test(asset.name);
                        const text = textual && asset.size <= TEXT_OPEN_MAX;
                        return (
                            <DownloadRow
                                key={asset.id}
                                name={asset.name}
                                file={asset}
                                href={blobUrl(asset.sha256, asset.name)}
                                open={{ onClick: () => setOpenAsset(showing ? null : asset.id), pressed: showing, text }}
                            >
                                {showing ? (
                                    text ? (
                                        <InlineText name={asset.name} file={asset} onClose={closeAsset} />
                                    ) : (
                                        <InlineFacts name={asset.name} file={asset} tooLarge={textual} onClose={closeAsset} />
                                    )
                                ) : null}
                            </DownloadRow>
                        );
                    })}
                </div>
            )}
        </article>
    );
}

/** Release notes as plain text, cut to four lines until opened. */
function Notes({ text }: { text: string }) {
    const ref = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [overflows, setOverflows] = useState(false);
    useLayoutEffect(() => {
        const node = ref.current;
        if (node) setOverflows(node.scrollHeight > node.clientHeight + 1);
    }, [text]);
    return (
        <div className="release-notes-wrap">
            <div ref={ref} className={open ? "release-notes open" : "release-notes"}>
                <Markdown text={text} />
            </div>
            {overflows || open ? (
                <button type="button" className="link-inline" onClick={() => setOpen(!open)} aria-expanded={open}>
                    {open ? "less" : "more"}
                </button>
            ) : null}
        </div>
    );
}
