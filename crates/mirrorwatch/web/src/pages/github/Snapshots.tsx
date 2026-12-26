import { CopyButton } from "pergola";
import { useState } from "react";
import type { RefChange, Snapshot } from "../../api/types";
import { IconArrowRight, IconBranch, IconChevronRight, IconTag } from "../../components/icons";
import { Badge, Empty } from "../../components/ui";
import { compareRefs, plural, refKind, refName, shortOid } from "../../lib/format";
import { Link, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import type { GithubDetail } from "../Item";
import { ChangeBadge, changeVerb, useSnapshotTime } from "./selection";

const PAGE = 30;

export function SnapshotsTab({ item }: { item: GithubDetail }) {
    const [shown, setShown] = useState(PAGE);
    const time = useSnapshotTime(item.snapshots);
    if (item.snapshots.length === 0) return <Empty>No snapshots yet</Empty>;
    const oldest = item.snapshots.at(-1);
    return (
        <ol className="timeline">
            {item.snapshots.slice(0, shown).map((snapshot, index) => (
                <SnapshotEntry key={snapshot.name} item={item} snapshot={snapshot} time={time.label(snapshot)} tooltip={time.tooltip(snapshot)} newest={index === 0} initial={snapshot === oldest} />
            ))}
            {item.snapshots.length > shown ? (
                <li className="timeline-more">
                    <button type="button" className="btn sm" onClick={() => setShown(item.snapshots.length)}>
                        Show {item.snapshots.length - shown} older
                    </button>
                </li>
            ) : null}
        </ol>
    );
}

/** A snapshot: when (with its id a copy away) | what changed. The initial copy starts closed. */
function SnapshotEntry({ item, snapshot, time, tooltip, newest, initial }: { item: GithubDetail; snapshot: Snapshot; time: string; tooltip: string; newest: boolean; initial: boolean }) {
    const [open, setOpen] = useState(!initial);
    const changes = [...snapshot.changes].sort((a, b) => compareRefs(a.ref, b.ref, item.default_branch));
    const branches = changes.filter((change) => refKind(change.ref) === "branch").length;
    const tags = changes.filter((change) => refKind(change.ref) === "tag").length;
    const summary = initial ? `${plural(branches, "branch", "branches")} · ${plural(tags, "tag")}` : plural(changes.length, "change");
    return (
        <li className="snapshot">
            <span className="snapshot-when-cell">
                <button type="button" className="snapshot-when" aria-expanded={open} onClick={() => setOpen(!open)}>
                    <IconChevronRight size={14} className={open ? "icon chevron open" : "icon chevron"} />
                    <time dateTime={snapshot.taken_at} title={tooltip}>
                        {time}
                    </time>
                </button>
                {newest ? <Badge>newest</Badge> : null}
                {initial ? <Badge>initial copy</Badge> : null}
                <CopyButton value={snapshot.name} label={`Copy snapshot id ${snapshot.name}`} size="sm" quiet />
            </span>
            <div className="snapshot-body">
                {open ? (
                    <ul className="changes">
                        {changes.map((change) => (
                            <ChangeRow key={change.ref} item={item} change={change} snapshot={snapshot.name} quiet={initial} />
                        ))}
                    </ul>
                ) : (
                    <button type="button" className="snapshot-summary" onClick={() => setOpen(true)}>
                        {summary}
                    </button>
                )}
            </div>
        </li>
    );
}

function ChangeRow({ item, change, snapshot, quiet }: { item: GithubDetail; change: RefChange; snapshot: string; quiet: boolean }) {
    const base = itemHref("github", item.name);
    const verb = changeVerb(change);
    const deleted = verb === "deleted";
    const tag = refKind(change.ref) === "tag";
    // A deleted ref opens in the snapshot before, the last one that still had it.
    const index = item.snapshots.findIndex((entry) => entry.name === snapshot);
    const before = item.snapshots[index + 1]?.name ?? null;
    const browse = deleted ? (before ? withQuery(base, { snapshot: before, ref: change.ref }) : null) : withQuery(base, { snapshot, ref: change.ref });
    const label = (
        <>
            {tag ? <IconTag size={13} /> : <IconBranch size={13} />}
            <span className={deleted ? "ref-name struck" : "ref-name"}>{refName(change.ref)}</span>
        </>
    );
    return (
        <li className="change">
            <span className="change-main">
                {browse ? (
                    <Link className="change-ref" href={browse} title={deleted ? "Browse its last copy" : `Browse ${refName(change.ref)} at this snapshot`}>
                        {label}
                    </Link>
                ) : (
                    <span className="change-ref">{label}</span>
                )}
                {quiet ? null : <ChangeBadge change={change} />}
            </span>
            <span className="change-oids hash">
                {verb === "new" ? (
                    <span>{shortOid(change.oid ?? "")}</span>
                ) : deleted ? (
                    <s>{change.previous_oid ? shortOid(change.previous_oid) : ""}</s>
                ) : (
                    <>
                        <span>{shortOid(change.previous_oid ?? "")}</span>
                        <IconArrowRight size={12} className="icon faint" />
                        <span>{shortOid(change.oid ?? "")}</span>
                    </>
                )}
            </span>
            {change.previous_oid && change.oid ? (
                <Link className="link change-action" href={withQuery(`${base}/compare`, { from: change.previous_oid, to: change.oid, ref: change.ref })}>
                    Compare →
                </Link>
            ) : null}
        </li>
    );
}
