import { useMemo, useState, type FormEvent } from "react";
import { repoApi } from "../../api/client";
import type { Patch } from "../../api/types";
import { PatchView } from "../../components/LazyDiff";
import { IconDownload } from "../../components/icons";
import { ErrorRow, Section, SkeletonRows } from "../../components/ui";
import { formatDateTime, refName, shortOid } from "../../lib/format";
import { Link, navigate, useLocation, withQuery } from "../../lib/router";
import { itemHref } from "../../lib/status";
import { useApi } from "../../lib/useApi";
import type { GithubDetail } from "../Item";

export function CommitPage({ item, oid }: { item: GithubDetail; oid: string }) {
    const read = useApi<Patch>(oid ? repoApi(item.name).commit(oid) : null);
    const base = itemHref("github", item.name);
    const commit = read.data?.commit;
    if (read.error) return <ErrorRow message={read.error} onRetry={read.reload} />;
    if (!read.data) return <SkeletonRows rows={6} />;
    return (
        <>
            <div className="card commit-card">
                <h2>{commit?.subject ?? shortOid(oid)}</h2>
                <div className="item-sub" style={{ marginTop: 0 }}>
                    {commit ? (
                        <>
                            <span className="muted">{commit.author}</span>
                            <span>{formatDateTime(commit.authored_at)}</span>
                        </>
                    ) : null}
                    <span className="mono">{oid}</span>
                    {commit?.parents.map((parent) => (
                        <span key={parent}>
                            parent{" "}
                            <Link className="mono link" href={`${base}/commit/${parent}`}>
                                {shortOid(parent)}
                            </Link>
                        </span>
                    ))}
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                    <Link className="btn sm" href={withQuery(`${base}/code`, { oid })}>
                        Browse files
                    </Link>
                    <a className="btn sm" href={repoApi(item.name).archive(oid)} download>
                        <IconDownload size={12} />
                        .tar.gz
                    </a>
                </div>
            </div>
            <PatchView patch={read.data.patch} truncated={read.data.truncated} />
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

export function CompareTab({ item }: { item: GithubDetail }) {
    const { params } = useLocation();
    const from = params.get("from") ?? "";
    const to = params.get("to") ?? "";
    const ref = params.get("ref");
    const read = useApi<Patch>(from && to ? repoApi(item.name).compare(from, to) : null);
    return (
        <>
            <div className="card">
                <RefCompareForm key={`ref:${ref ?? ""}:${from}:${to}`} item={item} initialRef={ref} from={from} to={to} />
                <CommitCompareForm key={`commits:${from}:${to}`} item={item} from={from} to={to} />
            </div>
            {from && to ? (
                <Section
                    title={
                        <span className="mono" style={{ fontSize: "var(--fs-body)" }}>
                            {ref ? `${refName(ref)}: ` : ""}
                            {shortOid(from)} → {shortOid(to)}
                        </span>
                    }
                    loading={read.loading}
                    error={read.error}
                    onRetry={read.reload}
                    card={false}
                >
                    {read.data ? <PatchView patch={read.data.patch} truncated={read.data.truncated} /> : null}
                </Section>
            ) : null}
        </>
    );
}

function go(item: GithubDetail, from: string, to: string, ref: string | null) {
    navigate(withQuery(`${itemHref("github", item.name)}/compare`, { from, to, ref }));
}

function RefCompareForm({ item, initialRef, from, to }: { item: GithubDetail; initialRef: string | null; from: string; to: string }) {
    const history = useMemo(() => refHistory(item), [item]);
    const refs = useMemo(
        () =>
            [...history.entries()]
                .filter(([, values]) => values.length > 1)
                .map(([name]) => name)
                .sort((a, b) => Number(b.startsWith("refs/heads/")) - Number(a.startsWith("refs/heads/")) || a.localeCompare(b)),
        [history],
    );
    const [ref, setRef] = useState(initialRef && refs.includes(initialRef) ? initialRef : (refs[0] ?? ""));
    const values = history.get(ref) ?? [];
    const latest = values.at(-1);
    const previous = values.at(-2);
    const [fromOid, setFromOid] = useState(values.some((value) => value.oid === from) ? from : (previous?.oid ?? ""));
    const [toOid, setToOid] = useState(values.some((value) => value.oid === to) ? to : (latest?.oid ?? ""));

    const changeRef = (next: string) => {
        setRef(next);
        const nextValues = history.get(next) ?? [];
        setFromOid(nextValues.at(-2)?.oid ?? "");
        setToOid(nextValues.at(-1)?.oid ?? "");
    };
    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (fromOid && toOid) go(item, fromOid, toOid, ref);
    };
    const option = (value: RefValue) => (
        <option key={value.snapshot} value={value.oid}>
            {formatDateTime(value.takenAt)} · {shortOid(value.oid)}
        </option>
    );

    if (refs.length === 0) return <p className="empty">No ref has changed between snapshots</p>;
    return (
        <form className="compare-form" onSubmit={submit}>
            <span className="label">A ref across snapshots</span>
            <div className="form-row">
                <label className="field">
                    <span className="field-label">Branch or tag</span>
                    <select className="select" value={ref} onChange={(event) => changeRef(event.target.value)}>
                        {refs.map((name) => (
                            <option key={name} value={name}>
                                {refName(name)}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="field">
                    <span className="field-label">From</span>
                    <select className="select" value={fromOid} onChange={(event) => setFromOid(event.target.value)}>
                        {[...values].reverse().map(option)}
                    </select>
                </label>
                <label className="field">
                    <span className="field-label">To</span>
                    <select className="select" value={toOid} onChange={(event) => setToOid(event.target.value)}>
                        {[...values].reverse().map(option)}
                    </select>
                </label>
                <button type="submit" className="btn primary" disabled={!fromOid || !toOid || fromOid === toOid}>
                    Compare
                </button>
            </div>
        </form>
    );
}

/** The backend reads only full SHA-1 or SHA-256 object ids, never an abbreviation. */
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function CommitCompareForm({ item, from, to }: { item: GithubDetail; from: string; to: string }) {
    const [fromOid, setFromOid] = useState(from);
    const [toOid, setToOid] = useState(to);
    const valid = (oid: string) => FULL_OID.test(oid.trim());
    const invalid = [fromOid, toOid].some((oid) => oid.trim() !== "" && !valid(oid));
    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (valid(fromOid) && valid(toOid)) go(item, fromOid.trim().toLowerCase(), toOid.trim().toLowerCase(), null);
    };
    return (
        <form className="compare-form" onSubmit={submit}>
            <span className="label">Two commits</span>
            <div className="form-row">
                <label className="field">
                    <span className="field-label">From</span>
                    <input
                        className="input mono"
                        value={fromOid}
                        onChange={(event) => setFromOid(event.target.value)}
                        placeholder="commit"
                        spellCheck={false}
                        size={22}
                    />
                </label>
                <label className="field">
                    <span className="field-label">To</span>
                    <input
                        className="input mono"
                        value={toOid}
                        onChange={(event) => setToOid(event.target.value)}
                        placeholder="commit"
                        spellCheck={false}
                        size={22}
                    />
                </label>
                <button type="submit" className="btn" disabled={!valid(fromOid) || !valid(toOid)}>
                    Compare
                </button>
            </div>
            {invalid ? <span className="form-error">Use full 40- or 64-character commit ids</span> : null}
        </form>
    );
}
