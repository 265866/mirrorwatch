import { useMemo, useState } from "react";
import type { Snapshot } from "../../api/types";
import { Section, Tag } from "../../components/ui";
import { formatDateTime, refKind, refName, shortOid } from "../../lib/format";
import { Link, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import type { GithubDetail } from "../Item";

const PAGE = 50;

interface Change {
    ref: string;
    oid: string | null;
    /** The ref's value before this snapshot, or null when the snapshot created it. */
    previous: string | null;
}

/** Each snapshot's changes with the value each ref had before, from the snapshots older than it. */
function withPrevious(snapshots: Snapshot[]): { snapshot: Snapshot; changes: Change[] }[] {
    const current = new Map<string, string | null>();
    const result: { snapshot: Snapshot; changes: Change[] }[] = [];
    for (const snapshot of [...snapshots].reverse()) {
        const changes = snapshot.changes.map((change) => {
            const previous = current.get(change.ref) ?? null;
            current.set(change.ref, change.oid);
            return { ref: change.ref, oid: change.oid, previous };
        });
        result.push({ snapshot, changes });
    }
    return result.reverse();
}

export function SnapshotsTab({ item }: { item: GithubDetail }) {
    const [shown, setShown] = useState(PAGE);
    const rows = useMemo(() => withPrevious(item.snapshots), [item.snapshots]);
    const base = itemHref("github", item.name);
    return (
        <Section
            title="Snapshots"
            caption={`${item.snapshots.length}`}
        >
            {rows.length === 0 ? (
                <p className="empty">No snapshots yet</p>
            ) : (
                <div className="timeline">
                    {rows.slice(0, shown).map(({ snapshot, changes }) => (
                        <div className="snapshot" key={snapshot.name}>
                            <div className="snapshot-when">
                                <span>{formatDateTime(snapshot.taken_at)}</span>
                                <span className="name">{snapshot.name}</span>
                            </div>
                            <div className="changes">
                                {changes.map((change) => (
                                    <ChangeRow key={change.ref} change={change} base={base} snapshot={snapshot.name} />
                                ))}
                            </div>
                        </div>
                    ))}
                    {rows.length > shown ? (
                        <div className="pager">
                            <span>
                                {shown} of {rows.length}
                            </span>
                            <button type="button" className="btn sm" onClick={() => setShown(rows.length)}>
                                Show all
                            </button>
                        </div>
                    ) : null}
                </div>
            )}
        </Section>
    );
}

function ChangeRow({ change, base, snapshot }: { change: Change; base: string; snapshot: string }) {
    const kind = refKind(change.ref);
    const deleted = change.oid === null;
    return (
        <div className="change">
            <Tag tone="info">{kind === "other" ? "ref" : kind}</Tag>
            <span className="ref">{refName(change.ref)}</span>
            <span className="oids">
                {deleted ? (
                    <>
                        <s>{change.previous ? shortOid(change.previous) : "?"}</s>
                    </>
                ) : change.previous ? (
                    <>
                        {shortOid(change.previous)} → {shortOid(change.oid ?? "")}
                    </>
                ) : (
                    shortOid(change.oid ?? "")
                )}
            </span>
            {deleted ? <Tag tone="danger">deleted</Tag> : change.previous ? null : <Tag tone="ok">new</Tag>}
            <span style={{ display: "inline-flex", gap: 12, marginLeft: "auto" }}>
                {change.previous && change.oid ? (
                    <Link
                        className="arrow-link"
                        href={withQuery(`${base}/compare`, { from: change.previous, to: change.oid, ref: change.ref })}
                    >
                        Compare →
                    </Link>
                ) : null}
                {change.oid || change.previous ? (
                    <Link
                        className="arrow-link"
                        href={withQuery(`${base}/code`, deleted ? { oid: change.previous } : { snapshot, ref: change.ref })}
                    >
                        Browse →
                    </Link>
                ) : null}
            </span>
        </div>
    );
}
