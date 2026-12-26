import { Badge, CopyButton, EmptyState, formatCount, IconArrowRight, IconChevronRight, LinkButton, LoadMore } from "pergola";
import { useState } from "react";
import type { RefChange, Snapshot } from "../../api/types";
import { IconBranch, IconTag } from "../../components/icons";
import { compareRefs, refKind, refName, shortOid } from "../../lib/format";
import { Link, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { fullDate, useTimeLabels } from "../../lib/times";
import type { GithubDetail } from "../Item";
import { ChangeBadge, changeVerb } from "./selection";

const PAGE = 30;

export function SnapshotsTab({ item }: { item: GithubDetail }) {
    const [shown, setShown] = useState(PAGE);
    const times = useTimeLabels(item.snapshots.map((snapshot) => snapshot.taken_at));
    if (item.snapshots.length === 0) return <EmptyState title="No snapshots yet" />;
    const oldest = item.snapshots.at(-1);
    return (
        <div className="panel">
            <ol>
                {item.snapshots.slice(0, shown).map((snapshot, index) => (
                    <SnapshotEntry key={snapshot.name} item={item} snapshot={snapshot} time={times[index] ?? ""} newest={index === 0} initial={snapshot === oldest} />
                ))}
            </ol>
            {item.snapshots.length > shown ? <LoadMore onMore={() => setShown(item.snapshots.length)} label={`Show ${item.snapshots.length - shown} older`} /> : null}
        </div>
    );
}

/** A snapshot: when (with its id a copy away) | what changed. The initial copy starts closed. */
function SnapshotEntry({ item, snapshot, time, newest, initial }: { item: GithubDetail; snapshot: Snapshot; time: string; newest: boolean; initial: boolean }) {
    const [open, setOpen] = useState(!initial);
    const changes = [...snapshot.changes].sort((a, b) => compareRefs(a.ref, b.ref, item.default_branch));
    const branches = changes.filter((change) => refKind(change.ref) === "branch").length;
    const tags = changes.filter((change) => refKind(change.ref) === "tag").length;
    const summary = initial ? `${formatCount(branches, "branch", "branches")} · ${formatCount(tags, "tag")}` : formatCount(changes.length, "change");
    return (
        <li className="snapshot">
            <span className="snapshot-when-cell">
                <button type="button" className="snapshot-when" aria-expanded={open} onClick={() => setOpen(!open)}>
                    <IconChevronRight size={14} className="chevron" />
                    <time dateTime={snapshot.taken_at} title={fullDate(snapshot.taken_at)}>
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
            <span className="change-oids mono">
                {verb === "new" ? (
                    <span>{shortOid(change.oid ?? "")}</span>
                ) : deleted ? (
                    <s>{change.previous_oid ? shortOid(change.previous_oid) : ""}</s>
                ) : (
                    <>
                        <span>{shortOid(change.previous_oid ?? "")}</span>
                        <IconArrowRight size={12} />
                        <span>{shortOid(change.oid ?? "")}</span>
                    </>
                )}
            </span>
            {change.previous_oid && change.oid ? (
                <LinkButton variant="link" href={withQuery(`${base}/compare`, { from: change.previous_oid, to: change.oid, ref: change.ref })}>
                    Compare →
                </LinkButton>
            ) : null}
        </li>
    );
}
