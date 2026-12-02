import { Fragment, useState, type FormEvent } from "react";
import { api } from "../api/client";
import type { Kind, Settings, Watchlist, WatchlistEntry } from "../api/types";
import { Page } from "../components/Shell";
import { ConfirmDialog, KindIcon, Section, Segmented } from "../components/ui";
import { refreshOverview } from "../lib/overviewStore";
import { Link } from "../lib/router";
import { itemHref, KIND_LABEL } from "../lib/status";
import { useAction, useApi } from "../lib/useApi";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;

export function WatchlistPage() {
    const read = useApi<Watchlist>(api.watchlist);
    const changed = () => {
        read.reload();
        void refreshOverview();
    };
    return (
        <Page title="Watchlist" updatedAt={read.updatedAt} refreshing={read.loading} onRefresh={read.reload}>
            <Section title="Add">
                <AddForm onAdded={changed} />
            </Section>
            <Section
                title="Watching"
                caption={read.data ? `${read.data.entries.length}` : undefined}
                loading={read.loading}
                error={read.error}
                onRetry={read.reload}
            >
                {read.data ? <Entries entries={read.data.entries} onChanged={changed} /> : null}
            </Section>
            <Section title="Settings" loading={read.loading && !read.data}>
                {read.data ? <SettingsForm settings={read.data.settings} onSaved={changed} /> : null}
            </Section>
        </Page>
    );
}

const URL_PATTERN = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com|huggingface\.co)\/([^/?#]*)\/?([^/?#]*)/i;

/** `owner/name` from what was typed, or from a pasted GitHub or Hugging Face URL. */
function entryName(input: string) {
    const text = input.trim();
    const url = URL_PATTERN.exec(text);
    if (!url) return text.replace(/\/+$/, "");
    // A clone URL ends in `.git`, and a page URL can go on past the name, as `/tree/main` does.
    return `${url[1]}/${(url[2] ?? "").replace(/\.git$/i, "")}`;
}

function AddForm({ onAdded }: { onAdded: () => void }) {
    const [kind, setKind] = useState<Kind>("github");
    const [name, setName] = useState("");
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(true);
    const action = useAction();
    const trimmed = entryName(name);
    const valid = NAME_PATTERN.test(trimmed);
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!valid) return;
        const entry: WatchlistEntry = { kind, name: trimmed, note: note.trim() || null, releases: kind === "github" && releases };
        if (await action.run(() => api.addEntry(entry))) {
            setName("");
            setNote("");
            onAdded();
        }
    };
    return (
        <form className="add-form" onSubmit={submit}>
            <Segmented
                label="Kind"
                value={kind}
                options={[
                    { value: "github", label: "GitHub" },
                    { value: "huggingface", label: "Hugging Face" },
                ]}
                onChange={setKind}
            />
            <div className="form-row">
                <label className="field name-input">
                    <span className="field-label">{kind === "github" ? "Repository" : "Model"}</span>
                    <input
                        className="input mono"
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        placeholder="owner/name"
                        spellCheck={false}
                        autoCapitalize="off"
                        autoComplete="off"
                        required
                    />
                </label>
                <label className="field note-input">
                    <span className="field-label">Note</span>
                    <input className="input" value={note} onChange={(event) => setNote(event.target.value)} />
                </label>
                {kind === "github" ? (
                    <label className="check" style={{ height: 30 }}>
                        <input type="checkbox" checked={releases} onChange={(event) => setReleases(event.target.checked)} />
                        Keep releases
                    </label>
                ) : null}
                <button type="submit" className="btn primary" disabled={!valid || action.busy}>
                    {action.busy ? "Adding" : "Add"}
                </button>
            </div>
            {name && !valid ? <span className="form-error">Use owner/name</span> : null}
            {action.error ? <span className="form-error">{action.error}</span> : null}
        </form>
    );
}

function Entries({ entries, onChanged }: { entries: WatchlistEntry[]; onChanged: () => void }) {
    const [removing, setRemoving] = useState<WatchlistEntry | null>(null);
    const remove = useAction();
    if (entries.length === 0) return <p className="empty">Nothing watched</p>;
    const sorted = [...entries].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    const confirmRemove = async () => {
        if (!removing) return;
        if (await remove.run(() => api.removeEntry(removing.kind, removing.name))) {
            setRemoving(null);
            onChanged();
        }
    };
    return (
        <>
            <div className="table-scroll">
                <table className="table">
                    <thead>
                        <tr>
                            <th scope="col">Item</th>
                            <th scope="col">Note</th>
                            <th scope="col">Releases</th>
                            <th scope="col">
                                <span className="visually-hidden">Actions</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {sorted.map((entry) => (
                            <EntryRow
                                key={`${entry.kind}:${entry.name}`}
                                entry={entry}
                                onChanged={onChanged}
                                onRemove={() => {
                                    remove.clearError();
                                    setRemoving(entry);
                                }}
                            />
                        ))}
                    </tbody>
                </table>
            </div>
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

function EntryRow({ entry, onChanged, onRemove }: { entry: WatchlistEntry; onChanged: () => void; onRemove: () => void }) {
    const [editing, setEditing] = useState(false);
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(false);
    const action = useAction();
    const github = entry.kind === "github";
    const edit = () => {
        setNote(entry.note ?? "");
        setReleases(entry.releases);
        action.clearError();
        setEditing(true);
    };
    const save = async (event: FormEvent) => {
        event.preventDefault();
        if (await action.run(() => api.editEntry(entry.kind, entry.name, { note: note.trim() || null, releases: github && releases }))) {
            setEditing(false);
            onChanged();
        }
    };
    const cancel = () => setEditing(false);
    const formId = `edit-${entry.kind}-${entry.name}`;
    return (
        <tr>
            <td>
                <span className="kind-icon" title={KIND_LABEL[entry.kind]}>
                    <KindIcon kind={entry.kind} />
                    <Link className="link" href={itemHref(entry.kind, entry.name)} style={{ color: "var(--text-primary)" }}>
                        {entry.name}
                    </Link>
                </span>
            </td>
            <td className="wrap" style={{ width: "100%" }}>
                {editing ? (
                    <form id={formId} onSubmit={save} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <input
                            className="input note-edit"
                            value={note}
                            onChange={(event) => setNote(event.target.value)}
                            aria-label={`Note for ${entry.name}`}
                            autoFocus
                            onKeyDown={(event) => {
                                if (event.key === "Escape") cancel();
                            }}
                        />
                        {action.error ? <span className="form-error">{action.error}</span> : null}
                    </form>
                ) : (
                    <span className={entry.note ? "muted" : "faint"}>{entry.note ?? "—"}</span>
                )}
            </td>
            <td>
                {!github ? (
                    <span className="faint">—</span>
                ) : editing ? (
                    <label className="check">
                        <input type="checkbox" form={formId} checked={releases} onChange={(event) => setReleases(event.target.checked)} />
                        Keep
                    </label>
                ) : entry.releases ? (
                    "Kept"
                ) : (
                    <span className="faint">Not kept</span>
                )}
            </td>
            <td>
                <div className="row-actions">
                    {/* Keyed apart: reusing the Edit button as Save would submit the form from the click on Edit. */}
                    {editing ? (
                        <Fragment key="editing">
                            <button type="submit" form={formId} className="btn sm primary" disabled={action.busy}>
                                Save
                            </button>
                            <button type="button" className="btn sm" onClick={cancel}>
                                Cancel
                            </button>
                        </Fragment>
                    ) : (
                        <Fragment key="idle">
                            <button type="button" className="btn sm" onClick={edit}>
                                Edit
                            </button>
                            <button type="button" className="btn sm danger" onClick={onRemove}>
                                Remove
                            </button>
                        </Fragment>
                    )}
                </div>
            </td>
        </tr>
    );
}

const SETTINGS_FIELDS: { key: keyof Settings; label: string; min: number; max?: number; unit: string }[] = [
    { key: "interval_minutes", label: "Interval", min: 1, unit: "min" },
    { key: "min_free_gb", label: "min_free_gb", min: 0, unit: "GB" },
    { key: "reserve_gb", label: "reserve_gb", min: 0, unit: "GB" },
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
    const [saved, setSaved] = useState(false);
    const parsed = Object.fromEntries(SETTINGS_FIELDS.map((field) => [field.key, Number(values[field.key])])) as unknown as Settings;
    const valid = SETTINGS_FIELDS.every((field) => {
        const value = parsed[field.key];
        return values[field.key].trim() !== "" && Number.isInteger(value) && value >= field.min && (field.max === undefined || value <= field.max);
    });
    const dirty = SETTINGS_FIELDS.some((field) => parsed[field.key] !== settings[field.key]);
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!valid) return;
        if (await action.run(() => api.saveSettings(parsed))) {
            setSaved(true);
            onSaved();
        }
    };
    return (
        <form className="settings-form" onSubmit={submit}>
            {SETTINGS_FIELDS.map((field) => (
                <label className="field" key={field.key}>
                    <span className="field-label">
                        {field.label} <span className="faint">· {field.unit}</span>
                    </span>
                    <input
                        className="input num"
                        type="number"
                        inputMode="numeric"
                        min={field.min}
                        max={field.max}
                        step={1}
                        value={values[field.key]}
                        onChange={(event) => {
                            setSaved(false);
                            setValues({ ...values, [field.key]: event.target.value });
                        }}
                        required
                    />
                </label>
            ))}
            <div className="actions">
                <button type="submit" className="btn primary" disabled={!valid || !dirty || action.busy}>
                    {action.busy ? "Saving" : "Save"}
                </button>
                {saved && !dirty ? <span className="tone-ok" style={{ fontSize: "var(--fs-meta)" }}>Saved</span> : null}
                {action.error ? <span className="form-error">{action.error}</span> : null}
            </div>
        </form>
    );
}
