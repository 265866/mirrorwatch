import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api/client";
import type { ItemSummary, Kind, Settings, Watchlist, WatchlistEntry } from "../api/types";
import { IconPencil, IconPlus, IconTrash } from "../components/icons";
import { Page, ThemeSwitch } from "../components/Shell";
import { ConfirmDialog, Empty, ErrorState, KindIcon, Pill, Segmented, Skeleton, SkeletonList, Spinner } from "../components/ui";
import { refreshOverview, useOverview } from "../lib/overviewStore";
import { Link, navigate, useLocation } from "../lib/router";
import { itemHref, itemStatus, KIND_LABEL, parseItemKey } from "../lib/status";
import { toast } from "../lib/toast";
import { useAction, useApi } from "../lib/useApi";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const URL_PATTERN = /^(?:https?:\/\/)?(?:www\.)?(github\.com|huggingface\.co)\/([^/?#]*)\/?([^/?#]*)/i;

function entryKey(entry: { kind: Kind; name: string }) {
    return `${entry.kind}:${entry.name.toLowerCase()}`;
}

/** `owner/name` and, for a pasted URL, the kind its site implies. */
function parseInput(input: string): { name: string; kind: Kind | null } {
    const text = input.trim();
    const url = URL_PATTERN.exec(text);
    if (!url) return { name: text.replace(/\/+$/, ""), kind: null };
    // A clone URL ends in `.git`, and a page URL can go on past the name, as `/tree/main` does.
    const kind: Kind = url[1]?.toLowerCase() === "github.com" ? "github" : "huggingface";
    return { name: `${url[2]}/${(url[3] ?? "").replace(/\.git$/i, "")}`, kind };
}

export function WatchlistPage() {
    const read = useApi<Watchlist>(api.watchlist);
    const [highlight, setHighlight] = useState<string | null>(null);
    const changed = () => {
        read.reload();
        void refreshOverview();
    };
    return (
        <Page title="Watchlist" updatedAt={read.updatedAt} refreshing={read.loading} onRefresh={read.reload}>
            <h1 className="page-title" tabIndex={-1}>
                Watchlist {read.data ? <span className="count">{read.data.entries.length}</span> : null}
            </h1>
            <AddForm
                entries={read.data?.entries ?? []}
                onAdded={(key) => {
                    setHighlight(key);
                    changed();
                }}
            />
            {read.error && !read.data ? (
                <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />
            ) : read.data ? (
                <Entries entries={read.data.entries} highlight={highlight} onChanged={changed} />
            ) : (
                <div className="list">
                    <SkeletonList rows={6} />
                </div>
            )}
            <div className="phone-only appearance">
                <span className="field-label">Theme</span>
                <ThemeSwitch />
            </div>
            <h2 className="section-title">Settings</h2>
            {read.data ? (
                <SettingsForm settings={read.data.settings} onSaved={changed} />
            ) : (
                <div className="card settings-card" aria-busy="true">
                    <Skeleton width="60%" height={32} />
                </div>
            )}
        </Page>
    );
}

function AddForm({ entries, onAdded }: { entries: WatchlistEntry[]; onAdded: (key: string) => void }) {
    const { params } = useLocation();
    const preset = parseItemKey(params.get("add"));
    // The kind for a bare owner/name. A pasted URL decides its own kind without changing this.
    const [kind, setKind] = useState<Kind>(preset?.kind ?? "github");
    const [input, setInput] = useState(preset?.name ?? "");
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(true);
    const [attempted, setAttempted] = useState(false);
    const action = useAction();
    const field = useRef<HTMLInputElement>(null);
    const parsed = parseInput(input);
    const effectiveKind = parsed.kind ?? kind;
    const fromUrl = parsed.kind !== null;
    const valid = NAME_PATTERN.test(parsed.name);
    const duplicate = valid && entries.some((entry) => entryKey(entry) === entryKey({ kind: effectiveKind, name: parsed.name }));
    const problem = !input.trim()
        ? "Enter owner/name or a URL"
        : !valid
          ? "Use owner/name, or paste a GitHub or Hugging Face URL"
          : duplicate
            ? `${parsed.name} is already on the watchlist`
            : null;
    const noun = effectiveKind === "github" ? "repository" : "model";

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        setAttempted(true);
        if (problem) {
            field.current?.focus();
            return;
        }
        const entry: WatchlistEntry = {
            kind: effectiveKind,
            name: parsed.name,
            note: note.trim() || null,
            releases: effectiveKind === "github" && releases,
        };
        if (await action.run(() => api.addEntry(entry))) {
            setInput("");
            setNote("");
            setKind("github");
            setReleases(true);
            setAttempted(false);
            if (params.get("add")) navigate("/watchlist", { replace: true });
            toast(`Added ${entry.name} · first copy runs now`, { tone: "ok", action: { label: "Open", href: itemHref(entry.kind, entry.name) } });
            onAdded(entryKey(entry));
            field.current?.focus();
        }
    };
    const shownProblem = (attempted || duplicate) && input.trim() ? problem : attempted ? problem : null;
    return (
        <form className="card add-form" onSubmit={(event) => void submit(event)} noValidate>
            <div className="add-kind">
                <Segmented
                    label="Kind for owner/name"
                    size="sm"
                    value={kind}
                    options={[
                        { value: "github", label: "GitHub" },
                        { value: "huggingface", label: "Hugging Face" },
                    ]}
                    onChange={setKind}
                />
                {fromUrl ? <span className="faint">The URL says {KIND_LABEL[effectiveKind]}</span> : null}
            </div>
            <div className="add-fields">
                <label className="field grow-2">
                    <span className="field-label">{effectiveKind === "github" ? "Repository" : "Model"}</span>
                    <input
                        ref={field}
                        className={shownProblem ? "input invalid" : "input"}
                        value={input}
                        onChange={(event) => {
                            setInput(event.target.value);
                            setAttempted(false);
                            action.clearError();
                        }}
                        placeholder={kind === "github" ? "owner/name or a GitHub URL" : "owner/name or a Hugging Face URL"}
                        spellCheck={false}
                        autoCapitalize="off"
                        autoComplete="off"
                        aria-invalid={shownProblem ? true : undefined}
                        aria-describedby="add-problem"
                    />
                </label>
                <label className="field grow">
                    <span className="field-label">Note</span>
                    <input className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="optional" />
                </label>
                {effectiveKind === "github" ? (
                    <label className="check">
                        <input type="checkbox" checked={releases} onChange={(event) => setReleases(event.target.checked)} />
                        Keep releases
                    </label>
                ) : null}
                <button type="submit" className="btn primary add-button" disabled={action.busy}>
                    {action.busy ? <Spinner /> : <IconPlus size={14} />}
                    Add {noun}
                </button>
            </div>
            <p id="add-problem" className="form-error" aria-live="polite">
                {shownProblem ?? action.error ?? ""}
            </p>
        </form>
    );
}

function Entries({ entries, highlight, onChanged }: { entries: WatchlistEntry[]; highlight: string | null; onChanged: () => void }) {
    const [removing, setRemoving] = useState<WatchlistEntry | null>(null);
    const [focusKey, setFocusKey] = useState<string | null>(null);
    const listRef = useRef<HTMLUListElement>(null);
    const remove = useAction();
    const overview = useOverview();
    const summaries = new Map(overview.data?.items.map((item) => [entryKey(item), item]) ?? []);
    const rank = (entry: WatchlistEntry) => {
        const summary = summaries.get(entryKey(entry));
        return summary ? itemStatus(summary).rank : 4;
    };
    // The overview's order: what needs attention first, then by name.
    const sorted = [...entries].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

    useEffect(() => {
        if (!focusKey) return;
        const target = listRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusKey)}"] .entry-name`);
        if (target) {
            target.focus();
            setFocusKey(null);
        }
    }, [focusKey, entries]);

    useEffect(() => {
        if (!highlight) return;
        listRef.current?.querySelector(`[data-key="${CSS.escape(highlight)}"]`)?.scrollIntoView({ block: "nearest" });
    }, [highlight, entries]);

    if (entries.length === 0) return <Empty>Nothing watched yet</Empty>;
    const confirmRemove = async () => {
        if (!removing) return;
        const target = removing;
        const index = sorted.findIndex((entry) => entryKey(entry) === entryKey(target));
        const next = sorted[index + 1] ?? sorted[index - 1] ?? null;
        if (await remove.run(() => api.removeEntry(target.kind, target.name))) {
            setRemoving(null);
            setFocusKey(next ? entryKey(next) : null);
            toast(`Stopped watching ${target.name} · its copies stay`, { tone: "neutral" });
            onChanged();
        }
    };
    return (
        <>
            <ul className="list entry-list" ref={listRef} aria-label="Watched items">
                <li className="list-head entry-head" aria-hidden="true">
                    <span>Item</span>
                    <span>Status</span>
                    <span>Releases</span>
                    <span />
                </li>
                {sorted.map((entry) => (
                    <EntryRow
                        key={entryKey(entry)}
                        entry={entry}
                        summary={summaries.get(entryKey(entry)) ?? null}
                        highlighted={highlight === entryKey(entry)}
                        onChanged={onChanged}
                        onRemove={() => {
                            remove.clearError();
                            setRemoving(entry);
                        }}
                    />
                ))}
            </ul>
            <ConfirmDialog
                open={removing !== null}
                title={removing ? `Stop watching ${removing.name}?` : ""}
                body="Its copies stay."
                confirmLabel="Stop watching"
                busy={remove.busy}
                error={remove.error}
                onConfirm={() => void confirmRemove()}
                onClose={() => setRemoving(null)}
            />
        </>
    );
}

function EntryRow({
    entry,
    summary,
    highlighted,
    onChanged,
    onRemove,
}: {
    entry: WatchlistEntry;
    summary: ItemSummary | null;
    highlighted: boolean;
    onChanged: () => void;
    onRemove: () => void;
}) {
    const status = summary ? itemStatus(summary) : null;
    const [editing, setEditing] = useState(false);
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(false);
    const action = useAction();
    const editButton = useRef<HTMLButtonElement>(null);
    const github = entry.kind === "github";
    const edit = () => {
        setNote(entry.note ?? "");
        setReleases(entry.releases);
        action.clearError();
        setEditing(true);
    };
    const cancel = () => {
        setEditing(false);
        window.setTimeout(() => editButton.current?.focus());
    };
    const save = async (event: FormEvent) => {
        event.preventDefault();
        const change = { note: note.trim() || null, releases: github && releases };
        if (change.note === entry.note && change.releases === entry.releases) {
            cancel();
            return;
        }
        if (await action.run(() => api.editEntry(entry.kind, entry.name, change))) {
            setEditing(false);
            toast(`Saved ${entry.name}`, { tone: "ok" });
            onChanged();
        }
    };
    const className = ["entry", highlighted ? "highlight" : "", editing ? "editing" : ""].filter(Boolean).join(" ");
    return (
        <li className={className} data-key={entryKey(entry)}>
            <KindIcon kind={entry.kind} />
            <div className="entry-main">
                <Link className="entry-name" href={itemHref(entry.kind, entry.name)}>
                    {entry.name}
                </Link>
                {editing ? (
                    <form className="entry-edit" onSubmit={(event) => void save(event)}>
                        <input
                            className="input"
                            value={note}
                            placeholder="Note"
                            onChange={(event) => setNote(event.target.value)}
                            aria-label={`Note for ${entry.name}`}
                            autoFocus
                            onKeyDown={(event) => {
                                if (event.key === "Escape") {
                                    event.preventDefault();
                                    cancel();
                                }
                            }}
                        />
                        {github ? (
                            <label className="check">
                                <input type="checkbox" checked={releases} onChange={(event) => setReleases(event.target.checked)} />
                                Keep releases
                            </label>
                        ) : null}
                        <div className="entry-edit-actions">
                            <button type="submit" className="btn sm primary" disabled={action.busy}>
                                {action.busy ? <Spinner size={12} /> : null}
                                Save
                            </button>
                            <button type="button" className="btn sm ghost" onClick={cancel}>
                                Cancel
                            </button>
                        </div>
                        {action.error ? <span className="form-error">{action.error}</span> : null}
                    </form>
                ) : entry.note ? (
                    <span className="entry-note">{entry.note}</span>
                ) : null}
            </div>
            {editing ? null : (
                <>
                    <span className="entry-status">{status ? <Pill tone={status.tone}>{status.label}</Pill> : null}</span>
                    <span className="entry-releases" title={github ? undefined : "Models have no releases"}>
                        {github ? entry.releases ? "kept" : <span className="faint">not kept</span> : <span className="faint">—</span>}
                    </span>
                    <span className="entry-actions">
                        <button ref={editButton} type="button" className="btn icon sm ghost" onClick={edit} aria-label={`Edit ${entry.name}`} title="Edit">
                            <IconPencil size={14} />
                        </button>
                        <button type="button" className="btn icon sm ghost" onClick={onRemove} aria-label={`Stop watching ${entry.name}`} title="Stop watching">
                            <IconTrash size={14} />
                        </button>
                    </span>
                </>
            )}
        </li>
    );
}

const SETTINGS_FIELDS: { key: keyof Settings; label: string; min: number; max?: number; unit: string }[] = [
    { key: "interval_minutes", label: "Check every", min: 1, unit: "min" },
    { key: "min_free_gb", label: "Min free disk", min: 0, unit: "GB" },
    { key: "reserve_gb", label: "Reserve", min: 0, unit: "GB" },
    { key: "zstd_level", label: "zstd level", min: 1, max: 19, unit: "1–19" },
];

type SettingsValues = Record<keyof Settings, string>;

function settingsValues(settings: Settings): SettingsValues {
    return {
        interval_minutes: String(settings.interval_minutes),
        min_free_gb: String(settings.min_free_gb),
        reserve_gb: String(settings.reserve_gb),
        zstd_level: String(settings.zstd_level),
    };
}

function rangeText(field: (typeof SETTINGS_FIELDS)[number]) {
    return field.max === undefined ? `${field.min} or more` : `${field.min}–${field.max}`;
}

function SettingsForm({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
    const [values, setValues] = useState(() => settingsValues(settings));
    // The settings the form last showed. When a reload brings others, each field the user hasn't
    // edited takes the new value, and each edited one keeps the edit.
    const [shown, setShown] = useState(settings);
    if (shown !== settings) {
        const before = settingsValues(shown);
        const after = settingsValues(settings);
        const next = { ...values };
        for (const field of SETTINGS_FIELDS) {
            if (values[field.key] === before[field.key]) next[field.key] = after[field.key];
        }
        setShown(settings);
        setValues(next);
    }
    const action = useAction();
    const errors = Object.fromEntries(
        SETTINGS_FIELDS.map((field) => {
            const text = values[field.key].trim();
            const value = Number(text);
            const ok = text !== "" && Number.isInteger(value) && value >= field.min && (field.max === undefined || value <= field.max);
            return [field.key, ok ? null : `Use a whole number, ${rangeText(field)}`];
        }),
    ) as Record<keyof Settings, string | null>;
    const valid = SETTINGS_FIELDS.every((field) => errors[field.key] === null);
    const parsed: Settings = {
        interval_minutes: Number(values.interval_minutes),
        min_free_gb: Number(values.min_free_gb),
        reserve_gb: Number(values.reserve_gb),
        zstd_level: Number(values.zstd_level),
    };
    const dirty = SETTINGS_FIELDS.some((field) => values[field.key].trim() !== String(settings[field.key]));
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!valid || !dirty) return;
        if (await action.run(() => api.saveSettings(parsed))) {
            toast("Settings saved", { tone: "ok" });
            onSaved();
        }
    };
    const reason = !dirty ? "Nothing changed" : !valid ? "Fix the marked field first" : undefined;
    return (
        <form className="card settings-card" onSubmit={(event) => void submit(event)} noValidate>
            <div className="settings-fields">
                {SETTINGS_FIELDS.map((field) => {
                    const error = errors[field.key];
                    return (
                        <label className="field" key={field.key}>
                            <span className="field-label">{field.label}</span>
                            <span className={error ? "input-unit invalid" : "input-unit"}>
                                <input
                                    className="input num"
                                    type="number"
                                    inputMode="numeric"
                                    min={field.min}
                                    max={field.max}
                                    step={1}
                                    value={values[field.key]}
                                    onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                                    aria-invalid={error ? true : undefined}
                                />
                                <span className="unit">{field.unit}</span>
                            </span>
                            {error ? <span className="form-error">{error}</span> : null}
                        </label>
                    );
                })}
            </div>
            <div className="settings-actions">
                <button type="submit" className="btn primary" disabled={!valid || !dirty || action.busy} title={reason}>
                    {action.busy ? <Spinner /> : null}
                    Save
                </button>
                {dirty ? (
                    <button type="button" className="btn ghost" onClick={() => setValues(settingsValues(settings))}>
                        Reset
                    </button>
                ) : null}
                {action.error ? <span className="form-error">{action.error}</span> : null}
            </div>
        </form>
    );
}
