import { useState } from "react";
import type { RefChange, Snapshot } from "../../api/types";
import { IconArrowRight, IconBranch, IconChevronRight, IconTag } from "../../components/icons";
import { Badge, CopyButton, Empty } from "../../components/ui";
import { compareRefs, formatFull, refKind, refName, shortOid } from "../../lib/format";
import { Link, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import type { GithubDetail } from "../Item";
import { changeSummary, changeVerb, useSnapshotTime } from "./selection";

const PAGE = 30;

export function SnapshotsTab({ item }: { item: GithubDetail }) {
    const [shown, setShown] = useState(PAGE);
    const time = useSnapshotTime(item.snapshots);
    if (item.snapshots.length === 0) return <Empty>No snapshots yet</Empty>;
    const oldest = item.snapshots.at(-1);
    return (
        <ol className="timeline">
            {item.snapshots.slice(0, shown).map((snapshot, index) => (
                <SnapshotEntry
                    key={snapshot.name}
                    item={item}
                    snapshot={snapshot}
                    time={time(snapshot)}
                    newest={index === 0}
                    initial={snapshot === oldest}
                />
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

function SnapshotEntry({
    item,
    snapshot,
    time,
    newest,
    initial,
}: {
    item: GithubDetail;
    snapshot: Snapshot;
    time: string;
    newest: boolean;
    initial: boolean;
}) {
    const [open, setOpen] = useState(!initial);
    const changes = [...snapshot.changes].sort((a, b) => compareRefs(a.ref, b.ref, item.default_branch));
    const forced = changes.some((change) => change.forced);
    return (
        <li className={forced ? "snapshot forced" : "snapshot"}>
            <div className="snapshot-when">
                <span className="snapshot-dot" aria-hidden="true" />
                <time dateTime={snapshot.taken_at} title={`${formatFull(snapshot.taken_at)} · ${snapshot.name}`}>
                    {time}
                </time>
                {newest ? <Badge>newest</Badge> : null}
                <CopyButton value={snapshot.name} label={`Copy snapshot id ${snapshot.name}`} className="btn icon sm ghost reveal" />
            </div>
            <div className="snapshot-body">
                {initial ? (
                    <button type="button" className="snapshot-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
                        <IconChevronRight size={14} className={open ? "icon chevron open" : "icon chevron"} />
                        {changeSummary(snapshot, true).replace(/^initial copy/, "Initial copy")}
                    </button>
                ) : null}
                {open ? (
                    <ul className="changes">
                        {changes.map((change) => (
                            <ChangeRow key={change.ref} item={item} change={change} snapshot={snapshot.name} quiet={initial} />
                        ))}
                    </ul>
                ) : null}
            </div>
        </li>
    );
}

function ChangeRow({ item, change, snapshot, quiet }: { item: GithubDetail; change: RefChange; snapshot: string; quiet: boolean }) {
    const base = itemHref("github", item.name);
    const verb = changeVerb(change);
    const deleted = verb === "deleted";
    const tag = refKind(change.ref) === "tag";
    const browse = deleted
        ? change.previous_oid
            ? withQuery(base, { oid: change.previous_oid })
            : null
        : withQuery(base, { snapshot, ref: change.ref });
    const label = (
        <>
            {tag ? <IconTag size={13} /> : <IconBranch size={13} />}
            <span className={deleted ? "ref-name struck" : "ref-name"}>{refName(change.ref)}</span>
        </>
    );
    return (
        <li className="change">
            {browse ? (
                <Link className="change-ref" href={browse} title={deleted ? "Browse its last copy" : `Browse ${refName(change.ref)} at this snapshot`}>
                    {label}
                </Link>
            ) : (
                <span className="change-ref">{label}</span>
            )}
            <span className="change-oids mono">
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
            {quiet ? null : (
                <Badge tone={verb === "force-pushed" ? "warning" : undefined}>{verb}</Badge>
            )}
            {change.previous_oid && change.oid ? (
                <Link
                    className="change-action link"
                    href={withQuery(`${base}/compare`, { from: change.previous_oid, to: change.oid, ref: change.ref })}
                >
                    Compare
                </Link>
            ) : null}
        </li>
    );
}
