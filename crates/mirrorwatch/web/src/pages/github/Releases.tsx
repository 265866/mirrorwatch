import { useLayoutEffect, useRef, useState } from "react";
import { blobUrl } from "../../api/client";
import type { Release } from "../../api/types";
import { DownloadRow } from "../../components/DownloadRow";
import { Markdown } from "../../components/Markdown";
import { Badge, Empty } from "../../components/ui";
import { formatFull, formatWhen } from "../../lib/format";
import { useNow } from "../../lib/useApi";
import type { GithubDetail } from "../Item";

export function ReleasesTab({ item }: { item: GithubDetail }) {
    if (item.releases.length === 0) return <Empty>{item.releases_kept ? "No releases" : "Releases aren't kept for this repository"}</Empty>;
    return (
        <div className="releases">
            {item.releases.map((release, index) => (
                <ReleaseCard key={release.id} release={release} latest={index === 0 && !release.prerelease && !release.draft} />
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

function ReleaseCard({ release, latest }: { release: Release; latest: boolean }) {
    const now = useNow();
    const name = extraName(release);
    return (
        <article className="card release">
            <header className="release-head">
                <h3 className="release-tag mono">{release.tag_name}</h3>
                {name ? <span className="release-name">{name}</span> : null}
                {latest ? <Badge>latest</Badge> : null}
                {release.prerelease ? <Badge>pre-release</Badge> : null}
                {release.draft ? <Badge>draft</Badge> : null}
                {release.published_at ? (
                    <time className="release-date" dateTime={release.published_at} title={formatFull(release.published_at)}>
                        {formatWhen(release.published_at, now)}
                    </time>
                ) : null}
            </header>
            {release.body?.trim() ? <Notes text={release.body.trim()} /> : null}
            {release.assets.length === 0 ? (
                <p className="empty">No files</p>
            ) : (
                <div className="download-list">
                    {release.assets.map((asset) => (
                        <DownloadRow key={asset.id} name={asset.name} file={asset} href={blobUrl(asset.sha256, asset.name)} />
                    ))}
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
                <button type="button" className="link-button" onClick={() => setOpen(!open)} aria-expanded={open}>
                    {open ? "less" : "more"}
                </button>
            ) : null}
        </div>
    );
}
