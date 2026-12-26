import { CopyButton } from "pergola";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, get, repoApi } from "../../api/client";
import type { BlobView, Commit, CompareView, Patch, RefState, Resolved } from "../../api/types";
import { PatchView, type DiffLinks } from "../../components/LazyDiff";
import { IconArrowLeft, IconArrowRight, IconBranch, IconDownload, IconFolder, IconHistory } from "../../components/icons";
import { Badge, ErrorState, Menu, Meta, Segmented, Skeleton, SkeletonList, Spinner, When } from "../../components/ui";
import { compareRefs, formatCount, plural, refName, shortOid } from "../../lib/format";
import { Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { useApi } from "../../lib/useApi";
import type { GithubDetail } from "../Item";
import { CommitRow } from "./Commits";
import { ChangeBadge, RefPicker, useSnapshotTime } from "./selection";
import { Picker, type PickerOption } from "../../components/Picker";

/** The changes' size, from the patch text: files, added lines, removed lines. */
function patchTotals(patch: string) {
    let files = 0;
    let added = 0;
    let removed = 0;
    for (const line of patch.split("\n")) {
        if (line.startsWith("diff --git ")) files += 1;
        else if (line.startsWith("+") && !line.startsWith("+++ ")) added += 1;
        else if (line.startsWith("-") && !line.startsWith("--- ")) removed += 1;
    }
    return { files, added, removed };
}

/**
 * A commit: a two-line head (subject with its actions; author · time · id · size), then its diff.
 * Opened from a compare's "Only before" list, it says the force-push dropped it and where it was kept.
 */
export function CommitPage({ item, oid }: { item: GithubDetail; oid: string }) {
    const read = useApi<Patch>(oid ? repoApi(item.name).commit(oid) : null);
    const base = itemHref("github", item.name);
    const commit = read.data?.commit;
    const { params } = useLocation();
    const path = params.get("path");
    const parent = commit?.parents[0] ?? null;
    const links = diffLinks(item, parent, oid);
    const totals = useMemo(() => (read.data ? patchTotals(read.data.patch) : null), [read.data]);
    const context = { snapshot: params.get("snapshot"), ref: params.get("ref"), path };
    if (read.error && !read.data) return <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />;
    return (
        <>
            <div className="commit-head">
                <div className="commit-head-line">
                    {read.data ? <h2 className="commit-head-subject">{commit?.subject ?? shortOid(oid)}</h2> : <Skeleton width="45%" height={18} />}
                    <div className="commit-head-actions">
                        {path ? (
                            <Link className="btn sm hide-phone" href={withQuery(`${base}/commits`, context)} title={`Commits that changed ${path}`}>
                                <IconHistory size={14} />
                                File history
                            </Link>
                        ) : null}
                        {commit?.parents.map((parentOid, index) => (
                            <Link key={parentOid} className="btn sm" href={withQuery(`${base}/commit/${parentOid}`, context)} title={`Parent commit ${parentOid}`}>
                                <IconArrowLeft size={14} />
                                <span>
                                    {commit.parents.length > 1 ? `Parent ${index + 1}` : "Parent"}
                                    <span className="hash"> {shortOid(parentOid)}</span>
                                </span>
                            </Link>
                        ))}
                        <Link className="btn sm hide-phone" href={withQuery(base, { oid })}>
                            <IconFolder size={14} />
                            Browse files
                        </Link>
                        <a className="btn sm" href={repoApi(item.name).archive(oid)} download title={`The code at ${shortOid(oid)} as .tar.gz`}>
                            <IconDownload size={14} />
                            .tar.gz
                        </a>
                        {/* A phone keeps one compact row: Parent, .tar.gz, and the rest in ⋯. */}
                        <Menu
                            label="Commit actions"
                            className="phone-only"
                            items={[
                                ...(path ? [{ label: "File history", icon: <IconHistory size={14} />, href: withQuery(`${base}/commits`, context) }] : []),
                                { label: "Browse files", icon: <IconFolder size={14} />, href: withQuery(base, { oid }) },
                            ]}
                        />
                    </div>
                </div>
                {read.data ? (
                    <Meta className="commit-head-meta">
                        {commit ? <span>{commit.author}</span> : null}
                        {commit ? <When at={commit.authored_at} /> : null}
                        <span className="oid">
                            <span className="hash">{shortOid(oid)}</span>
                            <CopyButton value={oid} label="Copy full commit id" />
                        </span>
                        {totals ? (
                            <span className="commit-head-totals">
                                {plural(totals.files, "file")}
                                {totals.added ? <span className="added num"> +{formatCount(totals.added)}</span> : null}
                                {totals.removed ? <span className="removed num"> −{formatCount(totals.removed)}</span> : null}
                            </span>
                        ) : null}
                    </Meta>
                ) : (
                    <Skeleton width="35%" />
                )}
                <DroppedNote item={item} />
            </div>
            {read.data ? <PatchView key={oid} patch={read.data.patch} truncated={read.data.truncated} links={links} totals={false} /> : <SkeletonList rows={10} meta={false} />}
        </>
    );
}

/** "Dropped from master by force-push · kept in snapshot Dec 1, 17:42", for a commit opened from a compare's "Only before". */
function DroppedNote({ item }: { item: GithubDetail }) {
    const { params } = useLocation();
    const time = useSnapshotTime(item.snapshots).label;
    const ref = params.get("ref");
    const from = params.get("from");
    if (params.get("dropped") !== "1" || !ref || !from) return null;
    const kept = refHistory(item).get(ref)?.find((value) => value.oid === from);
    const snapshot = kept ? item.snapshots.find((entry) => entry.name === kept.snapshot) : undefined;
    return (
        <span className="badge event dropped-note">
            <IconBranch size={11} />
            Dropped from {refName(ref)} by force-push{snapshot ? ` · kept in snapshot ${time(snapshot)}` : ""}
        </span>
    );
}

/** Opens a diff's files at the commit after the change, or before it for a deleted file. */
function diffLinks(item: GithubDetail, before: string | null, after: string): DiffLinks {
    const base = itemHref("github", item.name);
    const at = (deleted: boolean) => (deleted && before ? before : after);
    return {
        view: (path, deleted) => withQuery(base, { oid: at(deleted), file: path }),
        raw: (path, deleted) => repoApi(item.name).raw(at(deleted), path),
        load: async (file) => {
            const text = async (oid: string, path: string) => {
                const blob = await get<BlobView>(repoApi(item.name).blob(oid, path));
                if (blob.text === null || blob.truncated) throw new Error(`${path} can't be shown as text`);
                return { name: path, contents: blob.text };
            };
            if (!before) throw new Error("No parent to read the old side from");
            const [oldFile, newFile] = await Promise.all([text(before, file.prevName ?? file.name), text(after, file.name)]);
            return { oldFile, newFile };
        },
    };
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
    const changeButton = useRef<HTMLButtonElement>(null);
    const wasEditing = useRef(false);
    useEffect(() => {
        if (wasEditing.current && !editing) changeButton.current?.focus();
        wasEditing.current = editing;
    }, [editing]);
    const read = useApi<CompareView>(from && to ? repoApi(item.name).compare(from, to) : null);
    const fallback = useMemo(() => defaultComparison(item, ref), [item, ref]);
    // With nothing chosen, the tab opens on its best guess, such as the last force-push, at once.
    useEffect(() => {
        if (!from && !to && !editing && fallback) go(item, fallback.from, fallback.to, fallback.ref, true);
    }, [from, to, editing, fallback, item]);
    const showForm = editing || (!(from && to) && !fallback);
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
                    <button ref={changeButton} type="button" className="btn sm" onClick={() => setEditing(true)}>
                        Change
                    </button>
                </div>
            )}
            {from && to ? (
                read.error && !read.data ? (
                    <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />
                ) : read.data ? (
                    <>
                        <CommitLists item={item} view={read.data} refFull={ref} from={from} to={to} forced={wasForced(item, ref, from, to)} />
                        <PatchView key={`${from}:${to}`} patch={read.data.patch} truncated={read.data.truncated} links={diffLinks(item, from, to)} />
                    </>
                ) : (
                    <SkeletonList rows={10} meta={false} />
                )
            ) : null}
        </>
    );
}

/** The commits only one side has: on a force-push, what it dropped and what it put in their place. */
function CommitLists({ item, view, refFull, from, to, forced }: { item: GithubDetail; view: CompareView; refFull: string | null; from: string; to: string; forced: boolean }) {
    const base = itemHref("github", item.name);
    const name = refFull ? refName(refFull) : null;
    const { removed, added } = view;
    const rewritten = forced || removed.length > 0;
    if (removed.length === 0 && added.length === 0) return null;
    // A commit opened from here keeps the compare in its URL, so its page can say where it came from.
    const list = (commits: Commit[], dropped: boolean) => (
        <div className="list">
            {commits.map((commit) => (
                <CommitRow key={commit.oid} commit={commit} href={withQuery(`${base}/commit/${commit.oid}`, { ref: refFull, from, to, dropped: dropped && forced ? "1" : null })} />
            ))}
        </div>
    );
    return (
        <section className="compare-commits" aria-label="Commits">
            {rewritten ? (
                <div className="banner event">
                    <IconBranch size={14} />
                    <span className="banner-text">
                        <strong>{name ? `${name} was force-pushed` : "History was rewritten"}</strong>
                        {" · "}
                        {plural(removed.length, "commit")} dropped, {plural(added.length, "commit")} added
                        {view.more ? " (lists cut at 50)" : ""}
                    </span>
                </div>
            ) : null}
            <div className={removed.length > 0 && added.length > 0 ? "compare-columns" : undefined}>
                {removed.length > 0 ? (
                    <div>
                        <h3 className="section-title">
                            Only before <span className="count">{removed.length}</span>
                        </h3>
                        {list(removed, true)}
                    </div>
                ) : null}
                {added.length > 0 ? (
                    <div>
                        <h3 className="section-title">
                            {removed.length > 0 ? "Only after" : "Commits"} <span className="count">{added.length}</span>
                        </h3>
                        {list(added, false)}
                    </div>
                ) : null}
            </div>
        </section>
    );
}

function go(item: GithubDetail, from: string, to: string, ref: string | null, replace = false) {
    navigate(withQuery(`${itemHref("github", item.name)}/compare`, { from, to, ref }), { replace });
}

/** For the ref the other tabs had open, its newest change; else the newest force-push, else the default branch's newest change, else any ref's. */
function defaultComparison(item: GithubDetail, ref: string | null): { ref: string; from: string; to: string } | null {
    const changes = item.snapshots.flatMap((snapshot) => snapshot.changes).filter((change) => change.previous_oid && change.oid);
    const pick =
        (ref ? changes.find((change) => change.ref === ref) : undefined) ??
        changes.find((change) => change.forced) ??
        changes.find((change) => change.ref === item.default_branch) ??
        changes[0];
    return pick && pick.previous_oid && pick.oid ? { ref: pick.ref, from: pick.previous_oid, to: pick.oid } : null;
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
    // The switch sits in the form's own row, before its fields.
    const modeSwitch = (
        <div className="field">
            <span className="field-label">Compare</span>
            <Segmented
                label="Compare"
                value={mode}
                onChange={setMode}
                options={[
                    { value: "ref", label: "A ref over time" },
                    { value: "commits", label: "Two commits" },
                ]}
            />
        </div>
    );
    // Opening the panel moves focus into it; Escape closes it.
    const panel = useRef<HTMLDivElement>(null);
    useEffect(() => {
        panel.current?.querySelector<HTMLElement>("[role=radio][aria-checked=true], button")?.focus();
    }, []);
    return (
        <div
            ref={panel}
            className="compare-form"
            onKeyDown={(event) => {
                if (event.key === "Escape" && !event.defaultPrevented && !(event.target instanceof Element && event.target.closest(".picker-pop"))) {
                    event.preventDefault();
                    onDone();
                }
            }}
        >
            {mode === "ref" ? (
                <RefForm item={item} refs={refs} history={history} initialRef={initialRef} from={from} to={to} onDone={onDone} modeSwitch={modeSwitch} />
            ) : (
                <CommitsForm item={item} from={from} to={to} onDone={onDone} modeSwitch={modeSwitch} />
            )}
        </div>
    );
}

function RefForm({
    modeSwitch,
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
    modeSwitch: ReactNode;
}) {
    const time = useSnapshotTime(item.snapshots).label;
    const [ref, setRef] = useState(initialRef && refs.includes(initialRef) ? initialRef : (refs[0] ?? ""));
    const values = history.get(ref) ?? [];
    const [fromOid, setFromOid] = useState(values.some((value) => value.oid === from) ? from : (values.at(-2)?.oid ?? ""));
    const [toOid, setToOid] = useState(values.some((value) => value.oid === to) ? to : (values.at(-1)?.oid ?? ""));
    if (refs.length === 0) {
        return (
            <div className="form-row">
                {modeSwitch}
                <span className="empty-inline">No branch or tag has changed between snapshots</span>
            </div>
        );
    }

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
    const valueOptions: PickerOption<string>[] = [...values].reverse().map((value) => {
        const snapshot = snapshotOf(value.snapshot);
        const change = snapshot?.changes.find((candidate) => candidate.ref === ref);
        const initial = snapshot !== undefined && snapshot === item.snapshots.at(-1);
        const when = snapshot ? time(snapshot) : "";
        return {
            value: value.oid,
            text: `${value.oid} ${when}`,
            label: (
                <>
                    <span className="hash">{shortOid(value.oid)}</span> {when}
                </>
            ),
            chips: initial ? <Badge>initial copy</Badge> : change ? <ChangeBadge change={change} /> : undefined,
        };
    });
    return (
        <form className="form-row" onSubmit={submit}>
            {modeSwitch}
            <div className="field">
                <span className="field-label">Branch or tag</span>
                <RefPicker refs={refs} value={ref} defaultBranch={item.default_branch} onChange={changeRef} />
            </div>
            <div className="field">
                <span className="field-label">From</span>
                <Picker label="From" value={fromOid} options={valueOptions} onChange={setFromOid} />
            </div>
            <div className="field">
                <span className="field-label">To</span>
                <Picker label="To" value={toOid} options={valueOptions} onChange={setToOid} />
            </div>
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

function CommitsForm({ item, from, to, onDone, modeSwitch }: { item: GithubDetail; from: string; to: string; onDone: () => void; modeSwitch: ReactNode }) {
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
            {modeSwitch}
            {field("from", "From", fromText, setFromText)}
            {field("to", "To", toText, setToText)}
            <button type="submit" className="btn primary" disabled={busy || !fromText.trim() || !toText.trim()}>
                {busy ? <Spinner /> : null}
                Compare
            </button>
        </form>
    );
}
