import { Badge, Button, Callout, Combobox, type ComboboxOption, CopyButton, ErrorState, FieldGroup, formatCount, formatNumber, FormField, IconArrowLeft, IconArrowRight, IconDownload, LinkButton, Menu, MetaRow, RelativeTime, Section, SegmentedControl, Skeleton, TextField, useShortcuts } from "pergola";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ApiError, errorText, get, repoApi } from "../../api/client";
import type { CompareView, RefState } from "../../api/types";
import { PatchView, type DiffLinks } from "../../components/LazyDiff";
import { IconBranch, IconFolder, IconHistory } from "../../components/icons";
import { retryOf, useRead } from "../../lib/data";
import { compareRefs, refName, shortOid } from "../../lib/format";
import { Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import type { GithubDetail } from "../Item";
import { CommitTable } from "./Commits";
import { ChangeBadge, RefPicker, useSnapshotTimes } from "./selection";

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
    const read = useRead(oid ? repoApi(item.name).commit(oid) : null);
    const base = itemHref("github", item.name);
    const commit = read.data?.commit;
    const { params } = useLocation();
    const path = params.get("path");
    const parent = commit?.parents[0] ?? null;
    const links = diffLinks(item, parent, oid);
    const totals = useMemo(() => (read.data ? patchTotals(read.data.patch) : null), [read.data]);
    const context = { snapshot: params.get("snapshot"), ref: params.get("ref"), path };
    if (read.error && !read.data) return <ErrorState error={read.error} onRetry={retryOf(read)} />;
    return (
        <>
            <header className="commit-head">
                {read.data ? <h2>{commit?.subject ?? shortOid(oid)}</h2> : <Skeleton width="45%" height={18} />}
                <MetaRow className="muted">
                    {commit?.author}
                    {commit ? <RelativeTime at={commit.authored_at} /> : null}
                    <span className="mono digest">
                        {shortOid(oid)} <CopyButton size="sm" value={oid} label="Copy full commit id" />
                    </span>
                    {totals ? (
                        <span>
                            {formatCount(totals.files, "file")}
                            {totals.added ? <span className="added"> +{formatNumber(totals.added)}</span> : null}
                            {totals.removed ? <span className="removed"> −{formatNumber(totals.removed)}</span> : null}
                        </span>
                    ) : null}
                </MetaRow>
                <div className="commit-head-actions">
                    {commit?.parents.map((parentOid, index) => (
                        <LinkButton key={parentOid} size="sm" icon={<IconArrowLeft size={14} />} href={withQuery(`${base}/commit/${parentOid}`, context)} title={`Parent commit ${parentOid}`}>
                            {commit.parents.length > 1 ? `Parent ${index + 1}` : "Parent"} <span className="mono">{shortOid(parentOid)}</span>
                        </LinkButton>
                    ))}
                    <LinkButton size="sm" icon={<IconDownload size={14} />} href={repoApi(item.name).archive(oid)} download title={`The code at ${shortOid(oid)} as .tar.gz`}>
                        .tar.gz
                    </LinkButton>
                    <Menu
                        label="Commit actions"
                        size="sm"
                        items={[
                            ...(path ? [{ id: "history", label: "File history", icon: <IconHistory size={14} />, href: withQuery(`${base}/commits`, context) }] : []),
                            { id: "browse", label: "Browse files", icon: <IconFolder size={14} />, href: withQuery(base, { oid }) },
                        ]}
                    />
                </div>
            </header>
            <DroppedNote item={item} />
            {read.data ? <PatchView key={oid} patch={read.data.patch} truncated={read.data.truncated} links={links} totals={false} /> : <Skeleton lines={10} />}
        </>
    );
}

/** "Dropped from master by force-push · kept in snapshot Dec 1, 17:42", for a commit opened from a compare's "Only before". */
function DroppedNote({ item }: { item: GithubDetail }) {
    const { params } = useLocation();
    const time = useSnapshotTimes(item.snapshots);
    const ref = params.get("ref");
    const from = params.get("from");
    if (params.get("dropped") !== "1" || !ref || !from) return null;
    const kept = refHistory(item).get(ref)?.find((value) => value.oid === from);
    return (
        <Callout look="line" tone="warning" icon={<IconBranch size={16} />}>
            Dropped from {refName(ref)} by force-push{kept ? ` · kept in snapshot ${time(kept.snapshot)}` : ""}
        </Callout>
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
                const blob = await get(repoApi(item.name).blob(oid, path));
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
    const read = useRead(from && to ? repoApi(item.name).compare(from, to) : null);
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
                <div className="toolbar">
                    <span className="compare-range">
                        {ref ? <strong>{refName(ref)}</strong> : null}
                        <Link className="link" href={`${itemHref("github", item.name)}/commit/${from}`}>
                            {shortOid(from)}
                        </Link>
                        <IconArrowRight size={14} />
                        <Link className="link" href={`${itemHref("github", item.name)}/commit/${to}`}>
                            {shortOid(to)}
                        </Link>
                    </span>
                    <Button ref={changeButton} size="sm" onClick={() => setEditing(true)}>
                        Change
                    </Button>
                </div>
            )}
            {from && to ? (
                read.error && !read.data ? (
                    <ErrorState error={read.error} onRetry={retryOf(read)} />
                ) : read.data ? (
                    <>
                        <CommitLists item={item} view={read.data} refFull={ref} from={from} to={to} forced={wasForced(item, ref, from, to)} />
                        <PatchView key={`${from}:${to}`} patch={read.data.patch} truncated={read.data.truncated} links={diffLinks(item, from, to)} />
                    </>
                ) : (
                    <Skeleton lines={10} />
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
    const list = (label: string, commits: typeof removed, dropped: boolean) =>
        commits.length === 0 ? null : (
            <Section title={label} headingLevel={3} count={commits.length}>
                <CommitTable label={label} commits={commits} hrefOf={(commit) => withQuery(`${base}/commit/${commit.oid}`, { ref: refFull, from, to, dropped: dropped && forced ? "1" : null })} />
            </Section>
        );
    return (
        <>
            {rewritten ? (
                <Callout look="line" tone="warning" icon={<IconBranch size={16} />} title={name ? `${name} was force-pushed` : "History was rewritten"}>
                    {formatCount(removed.length, "commit")} dropped, {formatCount(added.length, "commit")} added
                    {view.more ? " (lists cut at 50)" : ""}
                </Callout>
            ) : null}
            <div className="compare-lists">
                {list("Only before", removed, true)}
                {list(removed.length > 0 ? "Only after" : "Commits", added, false)}
            </div>
        </>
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
    const modeSwitch = (
        <SegmentedControl
            label="Compare"
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
                { value: "ref", label: "A ref over time" },
                { value: "commits", label: "Two commits" },
            ]}
        />
    );
    // Opening the panel moves focus into it; Escape closes it.
    const panel = useRef<HTMLDivElement>(null);
    useEffect(() => {
        panel.current?.querySelector<HTMLElement>("input:checked, button")?.focus();
    }, []);
    useShortcuts([{ keys: "Escape", label: "Close the form", run: onDone, whileTyping: true }]);
    return (
        <div ref={panel} className="panel padded stack-tight">
            {modeSwitch}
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
    const time = useSnapshotTimes(item.snapshots);
    const [ref, setRef] = useState(initialRef && refs.includes(initialRef) ? initialRef : (refs[0] ?? ""));
    const values = history.get(ref) ?? [];
    const [fromOid, setFromOid] = useState(values.some((value) => value.oid === from) ? from : (values.at(-2)?.oid ?? ""));
    const [toOid, setToOid] = useState(values.some((value) => value.oid === to) ? to : (values.at(-1)?.oid ?? ""));
    if (refs.length === 0) return <p className="muted">No branch or tag has changed between snapshots</p>;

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
    const label = (value: RefValue) => `${shortOid(value.oid)} ${time(value.snapshot)}`;
    const valueOptions: ComboboxOption[] = [...values].reverse().map((value) => {
        const snapshot = snapshotOf(value.snapshot);
        const change = snapshot?.changes.find((candidate) => candidate.ref === ref);
        const initial = snapshot !== undefined && snapshot === item.snapshots.at(-1);
        return {
            value: value.oid,
            label: label(value),
            search: value.oid,
            content: (
                <span className="chips">
                    <span className="mono">{shortOid(value.oid)}</span> {time(value.snapshot)}
                    {initial ? <Badge>initial copy</Badge> : change ? <ChangeBadge change={change} /> : null}
                </span>
            ),
        };
    });
    const same = fromOid !== "" && fromOid === toOid;
    return (
        <form className="stack-tight" onSubmit={submit}>
            <FieldGroup legend="What to compare" hideLegend direction="row">
                <FormField label="Branch or tag">
                    <RefPicker refs={refs} value={ref} defaultBranch={item.default_branch} onChange={changeRef} />
                </FormField>
                <FormField label="From">
                    <Combobox size="sm" value={fromOid || null} options={valueOptions} onChange={setFromOid} searchFrom={9} />
                </FormField>
                <FormField label="To">
                    <Combobox size="sm" value={toOid || null} options={valueOptions} onChange={setToOid} searchFrom={9} />
                </FormField>
            </FieldGroup>
            <div>
                <Button type="submit" variant="primary" disabled={!fromOid || !toOid || same} disabledReason={same ? "Pick two different values" : undefined}>
                    Compare
                </Button>
            </div>
        </form>
    );
}

const HEX = /^[0-9a-f]{4,40}$/i;

/** A commit id prefix through `/resolve`, or a branch or tag name from the newest snapshot. */
async function resolveRev(item: GithubDetail, input: string, refs: RefState[] | null, signal: AbortSignal): Promise<{ oid: string } | { error: string }> {
    const text = input.trim();
    if (!text) return { error: "Enter a commit, branch or tag" };
    const byName = refs?.find((ref) => ref.ref === text || refName(ref.ref) === text);
    if (byName) return { oid: byName.oid };
    if (!HEX.test(text)) return { error: refs ? `No branch or tag named ${text}` : "The branches and tags aren't here yet" };
    try {
        const resolved = await get(repoApi(item.name).resolve(text), signal);
        return { oid: resolved.oid };
    } catch (error) {
        if (error instanceof ApiError && error.status === 404) return { error: `No commit ${text} in this copy` };
        if (error instanceof ApiError && error.status === 400) return { error: `${text} matches several commits; add digits` };
        return { error: errorText(error) };
    }
}

function CommitsForm({ item, from, to, onDone }: { item: GithubDetail; from: string; to: string; onDone: () => void }) {
    const newest = item.snapshots[0]?.name;
    const refs = useRead(newest ? repoApi(item.name).refs(newest) : null);
    const [fromText, setFromText] = useState(from);
    const [toText, setToText] = useState(to);
    const [errors, setErrors] = useState<{ from?: string; to?: string }>({});
    const [busy, setBusy] = useState(false);
    // The question on its way. Its answer counts only for the text it was asked for, and while the form is open.
    const asked = useRef<AbortController>(null);
    const forget = () => {
        asked.current?.abort();
        asked.current = null;
        setBusy(false);
    };
    useEffect(() => () => asked.current?.abort(), []);
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (busy) return;
        const { signal } = (asked.current = new AbortController());
        setBusy(true);
        const [a, b] = await Promise.all([resolveRev(item, fromText, refs.data, signal), resolveRev(item, toText, refs.data, signal)]);
        if (signal.aborted) return;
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
        <FormField label={label} error={errors[key]}>
            <TextField
                mono
                value={value}
                onValueChange={(text) => {
                    set(text);
                    forget();
                    if (errors[key]) setErrors({ ...errors, [key]: undefined });
                }}
                placeholder="commit id, branch or tag"
                autoComplete="off"
                maxLength={64}
            />
        </FormField>
    );
    return (
        <form className="stack-tight" onSubmit={(event) => void submit(event)} noValidate>
            <FieldGroup legend="What to compare" hideLegend direction="row">
                {field("from", "From", fromText, setFromText)}
                {field("to", "To", toText, setToText)}
            </FieldGroup>
            <div>
                <Button type="submit" variant="primary" busy={busy} disabled={!fromText.trim() || !toText.trim()}>
                    Compare
                </Button>
            </div>
        </form>
    );
}
