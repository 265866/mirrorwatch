import { repoApi } from "../../api/client";
import type { RefChange, RefState, Snapshot } from "../../api/types";
import { Picker, type PickerOption } from "../../components/Picker";
import { IconBranch } from "../../components/icons";
import { Badge, When } from "../../components/ui";
import { compareRefs, formatWhen, plural, refKind, refName, shortOid } from "../../lib/format";
import { hrefWithParams, Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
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
        errorStatus: refs.errorStatus,
        retry: refs.error ? refs.reload : undefined,
    };
}

export function changeVerb(change: RefChange): "new" | "deleted" | "force-pushed" | "moved" {
    if (change.oid === null) return "deleted";
    if (change.previous_oid === null) return "new";
    if (change.forced) return refKind(change.ref) === "tag" ? "moved" : "force-pushed";
    return "moved";
}

/** What happened to a ref, as a neutral chip; a force-push gets an icon. */
export function ChangeBadge({ change, withRef }: { change: RefChange; withRef?: boolean }) {
    const verb = changeVerb(change);
    return (
        <Badge tone={verb === "force-pushed" ? "event" : undefined} title={verb === "force-pushed" ? "Rewritten: the new commit doesn't contain the old one" : undefined}>
            {verb === "force-pushed" ? <IconBranch size={11} /> : null}
            {withRef ? `${refName(change.ref)} ${verb}` : verb}
        </Badge>
    );
}

/** A snapshot's changes as small chips: "master force-pushed", "ci-sync deleted", "+1". */
export function ChangeChips({ snapshot, initial, limit = 2 }: { snapshot: Snapshot; initial: boolean; limit?: number }) {
    if (initial) {
        const branches = snapshot.changes.filter((change) => refKind(change.ref) === "branch").length;
        const tags = snapshot.changes.filter((change) => refKind(change.ref) === "tag").length;
        return <Badge>{`initial copy · ${plural(branches, "branch", "branches")} · ${plural(tags, "tag")}`}</Badge>;
    }
    // Force-pushes first: they are what a snapshot is usually opened for.
    const sorted = [...snapshot.changes].sort((a, b) => Number(b.forced) - Number(a.forced));
    const shown = sorted.slice(0, limit);
    return (
        <>
            {shown.map((change) => (
                <ChangeBadge key={change.ref} change={change} withRef />
            ))}
            {sorted.length > shown.length ? <Badge>+{sorted.length - shown.length}</Badge> : null}
        </>
    );
}

/** Each snapshot's label, in the one date format. Snapshots taken in the same minute differ by their badges. */
export function useSnapshotTime() {
    const now = useNow();
    return (snapshot: Snapshot) => formatWhen(snapshot.taken_at, now);
}

export function SnapshotPicker({
    item,
    value,
    onChange,
    label = "Snapshot",
}: {
    item: GithubDetail;
    value: string;
    onChange: (snapshot: string) => void;
    label?: string;
}) {
    const time = useSnapshotTime();
    const oldest = item.snapshots.length - 1;
    const options: PickerOption<string>[] = item.snapshots.map((snapshot, index) => ({
        value: snapshot.name,
        label: time(snapshot),
        text: `${time(snapshot)} ${snapshot.changes.map((change) => refName(change.ref)).join(" ")}`,
        chips: (
            <>
                {index === 0 ? <Badge>newest</Badge> : null}
                <ChangeChips snapshot={snapshot} initial={index === oldest} limit={index === 0 ? 1 : 2} />
            </>
        ),
    }));
    const newest = value === item.snapshots[0]?.name;
    return (
        <Picker
            label={label}
            value={value}
            options={options}
            onChange={onChange}
            buttonChips={newest ? <Badge>newest</Badge> : <Badge>older snapshot</Badge>}
            filterable={item.snapshots.length > 8}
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

export function RefPicker({
    refs,
    value,
    defaultBranch,
    onChange,
    placeholder,
    label = "Branch or tag",
    deleted,
}: {
    refs: string[];
    value: string | null;
    defaultBranch: string | null;
    onChange: (ref: string) => void;
    placeholder?: string;
    label?: string;
    deleted?: Set<string>;
}) {
    // Without a recorded default branch, main or master stands in for it.
    const pinned = defaultBranch ?? refs.find((ref) => ref === "refs/heads/main" || ref === "refs/heads/master") ?? null;
    const options: PickerOption<string>[] = [...refs]
        .sort((a, b) => compareRefs(a, b, pinned))
        .map((ref) => ({
            value: ref,
            label: refName(ref),
            text: refName(ref),
            group: refKind(ref) === "tag" ? "Tags" : "Branches",
            chips: ref === pinned ? <Badge>default</Badge> : deleted?.has(ref) ? <Badge>deleted</Badge> : undefined,
        }));
    return <Picker label={label} mono value={value} options={options} onChange={onChange} placeholder={placeholder ?? "…"} filterable={options.length > 8} filterTarget />;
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

/**
 * On Code and Commits: when the ref on screen is the one the newest snapshot saw rewritten, a slim
 * strip says so and links the compare, as the Overview's chip does.
 */
export function ForcePushStrip({ item, selection }: { item: GithubDetail; selection: Selection }) {
    const rewrite = item.rewritten;
    const newest = selection.snapshot === item.snapshots[0]?.name;
    if (!rewrite || selection.pinned || !newest || selection.ref?.ref !== rewrite.ref) return null;
    const verb = refKind(rewrite.ref) === "tag" ? "moved" : "force-pushed";
    return (
        <div className="banner event" role="status">
            <IconBranch size={14} />
            <span className="banner-text">
                <strong>
                    {refName(rewrite.ref)} was {verb}
                </strong>{" "}
                <When at={rewrite.at} />
            </span>
            <span className="banner-end">
                <Link className="link" href={withQuery(`${itemHref("github", item.name)}/compare`, { ref: rewrite.ref, from: rewrite.from, to: rewrite.to })}>
                    Compare →
                </Link>
            </span>
        </div>
    );
}
