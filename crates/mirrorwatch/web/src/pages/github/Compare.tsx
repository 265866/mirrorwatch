import { useId, useMemo, useState, type FormEvent } from "react";
import { ApiError, get, repoApi } from "../../api/client";
import type { Commit, CompareView, Patch, RefState, Resolved } from "../../api/types";
import { PatchView } from "../../components/LazyDiff";
import { IconArrowRight, IconDownload, IconFolder } from "../../components/icons";
import { CopyButton, Empty, ErrorState, Segmented, Skeleton, SkeletonList, Spinner, StatusIcon, When } from "../../components/ui";
import { compareRefs, plural, refName, shortOid } from "../../lib/format";
import { Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { useApi } from "../../lib/useApi";
import type { GithubDetail } from "../Item";
import { CommitRow } from "./Commits";
import { useSnapshotTime } from "./selection";

export function CommitPage({ item, oid }: { item: GithubDetail; oid: string }) {
    const read = useApi<Patch>(oid ? repoApi(item.name).commit(oid) : null);
    const base = itemHref("github", item.name);
    const commit = read.data?.commit;
    if (read.error && !read.data) return <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />;
    return (
        <>
            <div className="commit-head">
                {read.data ? (
                    <>
                        <h2 className="commit-head-subject">{commit?.subject ?? shortOid(oid)}</h2>
                        <p className="commit-head-meta">
                            {commit ? (
                                <>
                                    <span>{commit.author}</span>
                                    <When at={commit.authored_at} />
                                </>
                            ) : null}
                            <span className="oid">
                                <span className="mono">{shortOid(oid)}</span>
                                <CopyButton value={oid} label="Copy full commit id" />
                            </span>
                            {commit?.parents.map((parent) => (
                                <span key={parent}>
                                    parent{" "}
                                    <Link className="mono link" href={`${base}/commit/${parent}`}>
                                        {shortOid(parent)}
                                    </Link>
                                </span>
                            ))}
                        </p>
                    </>
                ) : (
                    <>
                        <Skeleton width="50%" height={18} />
                        <Skeleton width="35%" />
                    </>
                )}
                <div className="commit-head-actions">
                    <Link className="btn sm" href={withQuery(base, { oid })}>
                        <IconFolder size={14} />
                        Browse files
                    </Link>
                    <a className="btn sm" href={repoApi(item.name).archive(oid)} download>
                        <IconDownload size={14} />
                        .tar.gz
                    </a>
                </div>
            </div>
            {read.data ? <PatchView patch={read.data.patch} truncated={read.data.truncated} /> : <SkeletonList rows={10} meta={false} />}
        </>
    );
}

interface RefValue {
    snapshot: string;
    takenAt: string;
    oid: string;
}

/** Every value each ref held, oldest first, from the snapshots' changes. Deletions are left out. */
function refHistory(item: GithubDetail): Map<string, RefValue[]> {
    const history = new Map<string, RefValue[]>();
    for (const snapshot of [...item.snapshots].reverse()) {
        for (const change of snapshot.changes) {
            if (change.oid === null) continue;
            const values = history.get(change.ref) ?? [];
            values.push({ snapshot: snapshot.name, takenAt: snapshot.taken_at, oid: change.oid });
            history.set(change.ref, values);
        }
    }
    return history;
}

function wasForced(item: GithubDetail, ref: string | null, from: string, to: string) {
    return item.snapshots.some((snapshot) =>
        snapshot.changes.some((change) => change.forced && change.previous_oid === from && change.oid === to && (ref === null || change.ref === ref)),
    );
}

export function CompareTab({ item }: { item: GithubDetail }) {
    const { params } = useLocation();
    const from = params.get("from") ?? "";
    const to = params.get("to") ?? "";
    const ref = params.get("ref");
    const [editing, setEditing] = useState(false);
    const read = useApi<CompareView>(from && to ? repoApi(item.name).compare(from, to) : null);
    const showForm = editing || !(from && to);
    return (
        <>
            {showForm ? (
                <CompareForm key={`${ref ?? ""}:${from}:${to}`} item={item} initialRef={ref} from={from} to={to} onDone={() => setEditing(false)} />
            ) : (
                <div className="compare-bar">
                    <span className="compare-range mono">
                        {ref ? <span className="compare-ref">{refName(ref)}</span> : null}
                        <Link className="link" href={`${itemHref("github", item.name)}/commit/${from}`}>
                            {shortOid(from)}
                        </Link>
                        <IconArrowRight size={14} className="icon faint" />
                        <Link className="link" href={`${itemHref("github", item.name)}/commit/${to}`}>
                            {shortOid(to)}
                        </Link>
                    </span>
                    <button type="button" className="btn sm" onClick={() => setEditing(true)}>
                        Change
                    </button>
                </div>
            )}
            {from && to ? (
                read.error && !read.data ? (
                    <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />
                ) : read.data ? (
                    <>
                        <CommitLists item={item} view={read.data} refName={ref ? refName(ref) : null} forced={wasForced(item, ref, from, to)} />
                        <PatchView patch={read.data.patch} truncated={read.data.truncated} />
                    </>
                ) : (
                    <SkeletonList rows={10} meta={false} />
                )
            ) : null}
        </>
    );
}

/** The commits only one side has: on a force-push, what it dropped and what it put in their place. */
function CommitLists({ item, view, refName: name, forced }: { item: GithubDetail; view: CompareView; refName: string | null; forced: boolean }) {
    const base = itemHref("github", item.name);
    const { removed, added } = view;
    const rewritten = forced || removed.length > 0;
    if (removed.length === 0 && added.length === 0) return null;
    const list = (commits: Commit[]) => (
        <div className="list">
            {commits.map((commit) => (
                <CommitRow key={commit.oid} commit={commit} href={`${base}/commit/${commit.oid}`} />
            ))}
        </div>
    );
    return (
        <section className="compare-commits" aria-label="Commits">
            {rewritten ? (
                <div className="banner warning">
                    <StatusIcon tone="warning" size={16} />
                    <div>
                        <strong>{name ? `${name} was force-pushed` : "History was rewritten"}</strong>
                        {" · "}
                        {plural(removed.length, "commit")} dropped, {plural(added.length, "commit")} added
                        {view.more ? " (lists cut at 50)" : ""}
                    </div>
                </div>
            ) : null}
            <div className={removed.length > 0 && added.length > 0 ? "compare-columns" : undefined}>
                {removed.length > 0 ? (
                    <div>
                        <h3 className="section-title">
                            Only before <span className="count">{removed.length}</span>
                        </h3>
                        {list(removed)}
                    </div>
                ) : null}
                {added.length > 0 ? (
                    <div>
                        <h3 className="section-title">
                            {removed.length > 0 ? "Only after" : "Commits"} <span className="count">{added.length}</span>
                        </h3>
                        {list(added)}
                    </div>
                ) : null}
            </div>
        </section>
    );
}

function go(item: GithubDetail, from: string, to: string, ref: string | null) {
    navigate(withQuery(`${itemHref("github", item.name)}/compare`, { from, to, ref }));
}

type Mode = "ref" | "commits";

function CompareForm({
    item,
    initialRef,
    from,
    to,
    onDone,
}: {
    item: GithubDetail;
    initialRef: string | null;
    from: string;
    to: string;
    onDone: () => void;
}) {
    const history = useMemo(() => refHistory(item), [item]);
    const refs = useMemo(
        () =>
            [...history.entries()]
                .filter(([, values]) => values.length > 1)
                .map(([name]) => name)
                .sort((a, b) => compareRefs(a, b, item.default_branch)),
        [history, item.default_branch],
    );
    const [mode, setMode] = useState<Mode>(refs.length > 0 && (initialRef || !from) ? "ref" : "commits");
    return (
        <div className="compare-form">
            <Segmented
                label="Compare"
                size="sm"
                value={mode}
                onChange={setMode}
                options={[
                    { value: "ref", label: "A ref over time" },
                    { value: "commits", label: "Two commits" },
                ]}
            />
            {mode === "ref" ? (
                <RefForm item={item} refs={refs} history={history} initialRef={initialRef} from={from} to={to} onDone={onDone} />
            ) : (
                <CommitsForm item={item} from={from} to={to} onDone={onDone} />
            )}
        </div>
    );
}

function RefForm({
    item,
    refs,
    history,
    initialRef,
    from,
    to,
    onDone,
}: {
    item: GithubDetail;
    refs: string[];
    history: Map<string, RefValue[]>;
    initialRef: string | null;
    from: string;
    to: string;
    onDone: () => void;
}) {
    const time = useSnapshotTime(item.snapshots);
    const [ref, setRef] = useState(initialRef && refs.includes(initialRef) ? initialRef : (refs[0] ?? ""));
    const values = history.get(ref) ?? [];
    const [fromOid, setFromOid] = useState(values.some((value) => value.oid === from) ? from : (values.at(-2)?.oid ?? ""));
    const [toOid, setToOid] = useState(values.some((value) => value.oid === to) ? to : (values.at(-1)?.oid ?? ""));
    if (refs.length === 0) return <Empty>No branch or tag has changed between snapshots</Empty>;

    const changeRef = (next: string) => {
        setRef(next);
        const nextValues = history.get(next) ?? [];
        setFromOid(nextValues.at(-2)?.oid ?? "");
        setToOid(nextValues.at(-1)?.oid ?? "");
    };
    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (fromOid && toOid && fromOid !== toOid) {
            onDone();
            go(item, fromOid, toOid, ref);
        }
    };
    const snapshotOf = (name: string) => item.snapshots.find((snapshot) => snapshot.name === name);
    const option = (value: RefValue) => {
        const snapshot = snapshotOf(value.snapshot);
        return (
            <option key={value.snapshot} value={value.oid}>
                {shortOid(value.oid)} · {snapshot ? time(snapshot) : value.takenAt}
            </option>
        );
    };
    return (
        <form className="form-row" onSubmit={submit}>
            <label className="field">
                <span className="field-label">Branch or tag</span>
                <select className="select mono" value={ref} onChange={(event) => changeRef(event.target.value)}>
                    {refs.map((name) => (
                        <option key={name} value={name}>
                            {refName(name)}
                        </option>
                    ))}
                </select>
            </label>
            <label className="field">
                <span className="field-label">From</span>
                <select className="select mono" value={fromOid} onChange={(event) => setFromOid(event.target.value)}>
                    {[...values].reverse().map(option)}
                </select>
            </label>
            <label className="field">
                <span className="field-label">To</span>
                <select className="select mono" value={toOid} onChange={(event) => setToOid(event.target.value)}>
                    {[...values].reverse().map(option)}
                </select>
            </label>
            <button type="submit" className="btn primary" disabled={!fromOid || !toOid || fromOid === toOid} title={fromOid === toOid ? "Pick two different values" : undefined}>
                Compare
            </button>
        </form>
    );
}

const HEX = /^[0-9a-f]{4,40}$/i;

/** A commit id prefix through `/resolve`, or a branch or tag name from the newest snapshot. */
async function resolveRev(item: GithubDetail, input: string, refs: RefState[] | null): Promise<{ oid: string } | { error: string }> {
    const text = input.trim();
    if (!text) return { error: "Enter a commit, branch or tag" };
    const byName = refs?.find((ref) => ref.ref === text || refName(ref.ref) === text);
    if (byName) return { oid: byName.oid };
    if (!HEX.test(text)) return { error: `No branch or tag named ${text}` };
    try {
        const resolved = await get<Resolved>(repoApi(item.name).resolve(text));
        return { oid: resolved.oid };
    } catch (error) {
        if (error instanceof ApiError && error.status === 404) return { error: `No commit ${text} in this copy` };
        if (error instanceof ApiError && error.status === 400) return { error: `${text} matches several commits; add digits` };
        return { error: error instanceof Error ? error.message : String(error) };
    }
}

function CommitsForm({ item, from, to, onDone }: { item: GithubDetail; from: string; to: string; onDone: () => void }) {
    const refs = useApi<RefState[]>(repoApi(item.name).refs());
    const [fromText, setFromText] = useState(from);
    const [toText, setToText] = useState(to);
    const [errors, setErrors] = useState<{ from?: string; to?: string }>({});
    const [busy, setBusy] = useState(false);
    const formId = useId();
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        const [a, b] = await Promise.all([resolveRev(item, fromText, refs.data), resolveRev(item, toText, refs.data)]);
        setBusy(false);
        const next = { from: "error" in a ? a.error : undefined, to: "error" in b ? b.error : undefined };
        if (!next.from && !next.to && "oid" in a && "oid" in b && a.oid === b.oid) next.to = "Both name the same commit";
        setErrors(next);
        if (!next.from && !next.to && "oid" in a && "oid" in b) {
            onDone();
            go(item, a.oid, b.oid, null);
        }
    };
    const field = (key: "from" | "to", label: string, value: string, set: (value: string) => void) => (
        <div className="field grow">
            <label className="field-label" htmlFor={`${formId}-${key}`}>
                {label}
            </label>
            <input
                id={`${formId}-${key}`}
                aria-describedby={errors[key] ? `${formId}-${key}-error` : undefined}
                className={errors[key] ? "input mono invalid" : "input mono"}
                value={value}
                onChange={(event) => {
                    set(event.target.value);
                    if (errors[key]) setErrors({ ...errors, [key]: undefined });
                }}
                placeholder="commit id, branch or tag"
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                maxLength={64}
                aria-invalid={errors[key] ? true : undefined}
            />
            {errors[key] ? (
                <span className="form-error" id={`${formId}-${key}-error`}>
                    {errors[key]}
                </span>
            ) : null}
        </div>
    );
    return (
        <form className="form-row" onSubmit={(event) => void submit(event)} noValidate>
            {field("from", "From", fromText, setFromText)}
            {field("to", "To", toText, setToText)}
            <button type="submit" className="btn primary" disabled={busy || !fromText.trim() || !toText.trim()}>
                {busy ? <Spinner /> : null}
                Compare
            </button>
        </form>
    );
}
