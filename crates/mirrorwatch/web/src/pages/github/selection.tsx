import { repoApi } from "../../api/client";
import type { RefChange, RefState, Snapshot } from "../../api/types";
import { compareRefs, formatWhen, formatWhenPrecise, plural, refKind, refName, shortOid } from "../../lib/format";
import { hrefWithParams, navigate, useLocation } from "../../lib/router";
import { useApi, useNow } from "../../lib/useApi";
import type { GithubDetail } from "../Item";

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
    errorStatus: number | null;
    retry?: () => void;
}

/** The snapshot, ref and commit the URL selects, shared by Code and Commits. */
export function useSelection(item: GithubDetail): Selection {
    const { params } = useLocation();
    const snapshot = params.get("snapshot") ?? item.snapshots[0]?.name ?? "";
    const oidParam = params.get("oid");
    const refs = useApi<RefState[]>(item.snapshots.length > 0 ? repoApi(item.name).refs(snapshot || undefined) : null);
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
        errorStatus: refs.errorStatus,
        retry: refs.error ? refs.reload : undefined,
    };
}

function sameMinute(a: string, b: string) {
    return Math.floor(Date.parse(a) / 60_000) === Math.floor(Date.parse(b) / 60_000);
}

/** What a snapshot changed, in a few words: "master force-pushed · ci-sync deleted · +1". */
export function changeSummary(snapshot: Snapshot, initial: boolean) {
    if (initial) {
        const branches = snapshot.changes.filter((change) => refKind(change.ref) === "branch").length;
        const tags = snapshot.changes.filter((change) => refKind(change.ref) === "tag").length;
        return `initial copy · ${plural(branches, "branch", "branches")} · ${plural(tags, "tag")}`;
    }
    const words = snapshot.changes.slice(0, 2).map((change) => `${refName(change.ref)} ${changeVerb(change)}`);
    const more = snapshot.changes.length - words.length;
    return more > 0 ? `${words.join(" · ")} · +${more}` : words.join(" · ");
}

export function changeVerb(change: RefChange): "new" | "deleted" | "force-pushed" | "moved" {
    if (change.oid === null) return "deleted";
    if (change.previous_oid === null) return "new";
    return change.forced ? "force-pushed" : "moved";
}

/** The snapshot's time, with seconds when another snapshot shares its minute. */
export function useSnapshotTime(snapshots: Snapshot[]) {
    const now = useNow();
    return (snapshot: Snapshot) =>
        snapshots.some((other) => other !== snapshot && sameMinute(other.taken_at, snapshot.taken_at))
            ? formatWhenPrecise(snapshot.taken_at, now)
            : formatWhen(snapshot.taken_at, now);
}

/** The snapshot and branch-or-tag pickers. Switching keeps the open path; Code checks it exists. */
export function Pickers({ item, selection, resetOnChange = [] }: { item: GithubDetail; selection: Selection; resetOnChange?: string[] }) {
    const { params } = useLocation();
    const time = useSnapshotTime(item.snapshots);
    const refParam = params.get("ref");
    const value = selection.pinned ? "" : (selection.ref?.ref ?? "");
    const sorted = [...(selection.refs ?? [])].sort((a, b) => compareRefs(a.ref, b.ref, item.default_branch));
    const branches = sorted.filter((ref) => refKind(ref.ref) !== "tag");
    const tags = sorted.filter((ref) => refKind(ref.ref) === "tag");
    const reset = Object.fromEntries(resetOnChange.map((key) => [key, null]));
    const oldest = item.snapshots.length - 1;
    return (
        <>
            <label className="picker">
                <span className="visually-hidden">Snapshot</span>
                <select
                    className="select"
                    value={selection.snapshot}
                    onChange={(event) => navigate(hrefWithParams({ snapshot: event.target.value, oid: null, ...reset }))}
                >
                    {item.snapshots.map((snapshot, index) => (
                        <option key={snapshot.name} value={snapshot.name}>
                            {time(snapshot)}
                            {index === 0 ? " · newest" : ""} · {changeSummary(snapshot, index === oldest)}
                        </option>
                    ))}
                </select>
            </label>
            <label className="picker">
                <span className="visually-hidden">Branch or tag</span>
                <select
                    className="select mono"
                    value={value}
                    onChange={(event) => navigate(hrefWithParams({ ref: event.target.value, oid: null, ...reset }))}
                    disabled={!selection.refs}
                >
                    {/* Without an option for "", the select would show the first ref while selecting none. */}
                    {value === "" ? (
                        <option value="">{selection.pinned && selection.oid ? shortOid(selection.oid) : refParam ? refName(refParam) : "…"}</option>
                    ) : null}
                    {branches.length > 0 ? (
                        <optgroup label="Branches">
                            {branches.map((ref) => (
                                <option key={ref.ref} value={ref.ref}>
                                    {refName(ref.ref)}
                                </option>
                            ))}
                        </optgroup>
                    ) : null}
                    {tags.length > 0 ? (
                        <optgroup label="Tags">
                            {tags.map((ref) => (
                                <option key={ref.ref} value={ref.ref}>
                                    {refName(ref.ref)}
                                </option>
                            ))}
                        </optgroup>
                    ) : null}
                </select>
            </label>
        </>
    );
}
