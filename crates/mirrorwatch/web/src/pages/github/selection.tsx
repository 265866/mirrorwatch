import { Badge, Combobox, type ComboboxOption, formatCount, useShortcuts } from "pergola";
import { useRef } from "react";
import { repoApi } from "../../api/client";
import type { RefChange, RefState, Snapshot } from "../../api/types";
import { IconBranch } from "../../components/icons";
import { compareRefs, refKind, refName, shortOid } from "../../lib/format";
import { hrefWithParams, navigate, useLocation } from "../../lib/router";
import { useTimeLabels } from "../../lib/times";
import { retryOf, useApi } from "../../lib/useApi";
import type { GithubDetail } from "../Item";

/** A picker gets a field to filter it once it has more options than this. */
const FILTER_FROM = 9;

/** The ref to open when the URL names none: the default branch, else main or master, else any branch. */
function defaultRef(refs: RefState[], preferred: string | null) {
    for (const name of [preferred, "refs/heads/main", "refs/heads/master"]) {
        const found = refs.find((ref) => ref.ref === name);
        if (found) return found;
    }
    return refs.find((ref) => refKind(ref.ref) === "branch") ?? refs[0] ?? null;
}

export interface Selection {
    snapshot: string;
    refs: RefState[] | null;
    ref: RefState | null;
    /** The commit to read: the URL's `oid`, or the selected ref's. */
    oid: string | null;
    /** True when the URL pins a commit rather than a ref. */
    pinned: boolean;
    error: string | null;
    retry?: () => void;
}

/** The snapshot, ref and commit the URL selects, shared by Code and Commits. */
export function useSelection(item: GithubDetail): Selection {
    const { params } = useLocation();
    const snapshot = params.get("snapshot") ?? item.snapshots[0]?.name ?? "";
    const oidParam = params.get("oid");
    // Without a snapshot in the URL this reads the newest, the same path the item page prefetched.
    const refs = useApi<RefState[]>(item.snapshots.length > 0 ? repoApi(item.name).refs(params.get("snapshot") ?? undefined) : null);
    const refParam = params.get("ref");
    const ref = refs.data ? (refs.data.find((entry) => entry.ref === refParam) ?? (refParam ? null : defaultRef(refs.data, item.default_branch))) : null;
    const missingRef = refs.data && refParam && !ref && !oidParam ? `${refName(refParam)} isn't in this snapshot` : null;
    return {
        snapshot,
        refs: refs.data,
        ref,
        oid: oidParam ?? ref?.oid ?? null,
        pinned: oidParam !== null,
        error: refs.error ?? missingRef,
        retry: refs.error ? retryOf(refs) : undefined,
    };
}

export function changeVerb(change: RefChange): "new" | "deleted" | "force-pushed" | "moved" {
    if (change.oid === null) return "deleted";
    if (change.previous_oid === null) return "new";
    if (change.forced) return refKind(change.ref) === "tag" ? "moved" : "force-pushed";
    return "moved";
}

/** What happened to a ref. Only a force-push has a color and an icon. */
export function ChangeBadge({ change, withRef }: { change: RefChange; withRef?: boolean }) {
    const verb = changeVerb(change);
    const forced = verb === "force-pushed";
    return (
        <Badge tone={forced ? "warning" : undefined} icon={forced ? <IconBranch size={11} /> : undefined} title={forced ? "Rewritten: the new commit doesn't contain the old one" : undefined}>
            {withRef ? `${refName(change.ref)} ${verb}` : verb}
        </Badge>
    );
}

/** A snapshot's changes as small chips: "master force-pushed", "ci-sync deleted", "+1". */
export function ChangeChips({ snapshot, initial, limit = 2 }: { snapshot: Snapshot; initial: boolean; limit?: number }) {
    if (initial) {
        const branches = snapshot.changes.filter((change) => refKind(change.ref) === "branch").length;
        const tags = snapshot.changes.filter((change) => refKind(change.ref) === "tag").length;
        return <Badge>{`initial copy · ${formatCount(branches, "branch", "branches")} · ${formatCount(tags, "tag")}`}</Badge>;
    }
    // Force-pushes first: they are what a snapshot is usually opened for.
    const sorted = [...snapshot.changes].sort((a, b) => Number(b.forced) - Number(a.forced));
    const shown = sorted.slice(0, limit);
    return (
        <>
            {shown.map((change) => (
                <ChangeBadge key={change.ref} change={change} withRef />
            ))}
            {sorted.length > shown.length ? (
                <Badge title={sorted.slice(shown.length).map((change) => `${refName(change.ref)} ${changeVerb(change)}`).join("\n")}>{`+${formatCount(sorted.length - shown.length, "change")}`}</Badge>
            ) : null}
        </>
    );
}

/** Each snapshot's label by its name, told apart from the others: see `useTimeLabels`. */
export function useSnapshotTimes(snapshots: Snapshot[]): (name: string) => string {
    const labels = useTimeLabels(snapshots.map((snapshot) => snapshot.taken_at));
    const byName = new Map(snapshots.map((snapshot, index) => [snapshot.name, labels[index] ?? ""]));
    return (name) => byName.get(name) ?? "";
}

export function SnapshotPicker({ item, value, onChange }: { item: GithubDetail; value: string; onChange: (snapshot: string) => void }) {
    const time = useSnapshotTimes(item.snapshots);
    const oldest = item.snapshots.length - 1;
    const options: ComboboxOption[] = item.snapshots.map((snapshot, index) => ({
        value: snapshot.name,
        label: time(snapshot.name),
        search: snapshot.changes.map((change) => refName(change.ref)).join(" "),
        content: (
            <span className="chips">
                {time(snapshot.name)}
                {index === 0 ? <Badge>newest</Badge> : null}
                <ChangeChips snapshot={snapshot} initial={index === oldest} limit={index === 0 ? 1 : 2} />
            </span>
        ),
    }));
    return (
        <Combobox
            label="Snapshot"
            size="sm"
            value={value}
            options={options}
            onChange={onChange}
            searchFrom={FILTER_FROM}
            missingLabel={(name) => name}
            display={
                <span className="picked">
                    {time(value) || value}
                    <span className="desktop-only">
                        <Badge>{value === item.snapshots[0]?.name ? "newest" : "older snapshot"}</Badge>
                    </span>
                </span>
            }
        />
    );
}

/** Refs that a later snapshot deleted upstream: their newest change has no commit. */
export function deletedRefs(item: GithubDetail): Set<string> {
    const deleted = new Set<string>();
    const seen = new Set<string>();
    for (const snapshot of item.snapshots) {
        for (const change of snapshot.changes) {
            if (seen.has(change.ref)) continue;
            seen.add(change.ref);
            if (change.oid === null) deleted.add(change.ref);
        }
    }
    return deleted;
}

/** The picker that `/` opens. */
export function RefPicker({ refs, value, defaultBranch, onChange, placeholder, deleted }: { refs: string[]; value: string | null; defaultBranch: string | null; onChange: (ref: string) => void; placeholder?: string; deleted?: Set<string> }) {
    const control = useRef<HTMLElement>(null);
    useShortcuts([{ keys: "/", label: "Filter branches or tags", run: () => control.current?.click() }]);
    // Without a recorded default branch, main or master stands in for it.
    const pinned = defaultBranch ?? refs.find((ref) => ref === "refs/heads/main" || ref === "refs/heads/master") ?? null;
    const chip = (ref: string) => (ref === pinned ? <Badge>default</Badge> : deleted?.has(ref) ? <Badge>deleted</Badge> : null);
    const options: ComboboxOption[] = [...refs]
        .sort((a, b) => compareRefs(a, b, pinned))
        .map((ref) => ({ value: ref, label: refName(ref), content: <span className="chips">{refName(ref)}{chip(ref)}</span>, group: refKind(ref) === "tag" ? "Tags" : "Branches" }));
    return <Combobox ref={control} label="Branch or tag" mono size="sm" value={value} options={options} onChange={onChange} placeholder={placeholder ?? "…"} searchFrom={FILTER_FROM} display={value ? <span className="picked">{refName(value)}<span className="desktop-only">{chip(value)}</span></span> : undefined} />;
}

/** The snapshot and branch-or-tag pickers. Switching keeps the open path; Code checks it exists. */
export function Pickers({ item, selection, resetOnChange = [] }: { item: GithubDetail; selection: Selection; resetOnChange?: string[] }) {
    const { params } = useLocation();
    const refParam = params.get("ref");
    const reset = Object.fromEntries(resetOnChange.map((key) => [key, null]));
    return (
        <>
            <SnapshotPicker
                item={item}
                value={selection.snapshot}
                onChange={(snapshot) => navigate(hrefWithParams({ snapshot, oid: null, ...reset }))}
            />
            <RefPicker
                refs={selection.refs?.map((ref) => ref.ref) ?? []}
                value={selection.pinned ? null : (selection.ref?.ref ?? null)}
                defaultBranch={item.default_branch}
                deleted={deletedRefs(item)}
                onChange={(ref) => navigate(hrefWithParams({ ref, oid: null, ...reset }))}
                placeholder={selection.pinned && selection.oid ? shortOid(selection.oid) : refParam ? refName(refParam) : "…"}
            />
        </>
    );
}

