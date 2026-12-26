import { ThemeSwitch } from "pergola";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api/client";
import type { Settings, Storage, StorageMode, StorageSettings, Watchlist } from "../api/types";
import { IconCheck, IconCircleAlert } from "../components/icons";
import { Page } from "../components/Shell";
import { ErrorState, Segmented, Skeleton, Spinner, When } from "../components/ui";
import { formatBytes, formatCount } from "../lib/format";
import { refreshOverview } from "../lib/overviewStore";
import { useApi } from "../lib/useApi";

interface Field {
    key: keyof Settings;
    label: string;
    help: string;
    min: number;
    max?: number;
    unit: string;
}

const FIELDS: Field[] = [
    { key: "interval_minutes", label: "Check every", help: "How often a pass checks every item.", min: 1, unit: "min" },
    {
        key: "min_free_gb",
        label: "Alert below",
        help: "Sends one alert when free disk space drops below this.",
        min: 0,
        unit: "GB free",
    },
    {
        key: "reserve_gb",
        label: "Keep in reserve",
        help: "Skips a download that would leave less than this free.",
        min: 0,
        unit: "GB",
    },
    { key: "zstd_level", label: "Compression", help: "zstd level for kept files; higher is smaller and slower.", min: 1, max: 19, unit: "1–19" },
    {
        key: "parallel_checks",
        label: "Check at once",
        help: "How many items a pass checks at the same time. More finishes a pass sooner and uses more network and disk.",
        min: 1,
        max: 16,
        unit: "items",
    },
];

type Values = Record<keyof Settings, string>;

function toValues(settings: Settings): Values {
    return {
        interval_minutes: String(settings.interval_minutes),
        min_free_gb: String(settings.min_free_gb),
        reserve_gb: String(settings.reserve_gb),
        zstd_level: String(settings.zstd_level),
        parallel_checks: String(settings.parallel_checks),
    };
}

function rangeText(field: Field) {
    return field.max === undefined ? `${field.min} or more` : `${field.min}–${field.max}`;
}

export function SettingsPage() {
    const read = useApi<Watchlist>(api.watchlist);
    return (
        <Page title="Settings" updatedAt={read.updatedAt} refreshing={read.loading} onRefresh={read.reload}>
            <h1 className="page-title" tabIndex={-1}>
                Settings
            </h1>
            <section className="settings-group" aria-label="Service">
                {read.error && !read.data ? (
                    <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />
                ) : read.data ? (
                    <SettingsForm
                        settings={read.data.settings}
                        onSaved={() => {
                            read.reload();
                            void refreshOverview();
                        }}
                    />
                ) : (
                    <div className="card settings-rows" aria-busy="true">
                        {FIELDS.map((field) => (
                            <div className="setting-row" key={field.key}>
                                <Skeleton width={160} />
                                <Skeleton width={140} height={28} />
                            </div>
                        ))}
                    </div>
                )}
            </section>
            <StorageSection />
            {/* On a wide screen the theme switch is in the sidebar; a phone has no sidebar. */}
            <section className="settings-group phone-block" aria-labelledby="display-settings">
                <h2 className="section-title" id="display-settings">
                    This browser
                </h2>
                <div className="card settings-rows">
                    <div className="setting-row">
                        <div className="setting-text">
                            <span className="setting-label" title="System follows your device.">Theme</span>
                        </div>
                        <ThemeSwitch look="icons" />
                    </div>
                </div>
            </section>
        </Page>
    );
}

/** Each field saves on its own when it loses focus or on Enter, and says "Saved" beside it. */
function SettingsForm({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
    const [values, setValues] = useState(() => toValues(settings));
    // The settings the form last showed. When a reload brings others, each field the user isn't
    // editing takes the new value.
    const [shown, setShown] = useState(settings);
    if (shown !== settings) {
        const before = toValues(shown);
        const after = toValues(settings);
        const next = { ...values };
        for (const field of FIELDS) {
            if (values[field.key] === before[field.key]) next[field.key] = after[field.key];
        }
        setShown(settings);
        setValues(next);
    }
    const [saving, setSaving] = useState<keyof Settings | null>(null);
    const [saved, setSaved] = useState<keyof Settings | null>(null);
    const [failed, setFailed] = useState<{ key: keyof Settings; message: string } | null>(null);
    useEffect(() => {
        if (!saved) return;
        const timer = window.setTimeout(() => setSaved(null), 2500);
        return () => window.clearTimeout(timer);
    }, [saved]);
    const errorOf = (field: Field) => {
        const text = values[field.key].trim();
        const value = Number(text);
        const ok = text !== "" && Number.isInteger(value) && value >= field.min && (field.max === undefined || value <= field.max);
        return ok ? null : `Use a whole number, ${rangeText(field)}`;
    };
    const commit = async (field: Field) => {
        const text = values[field.key].trim();
        if (errorOf(field) || text === String(settings[field.key]) || saving) return;
        setSaving(field.key);
        setFailed(null);
        try {
            await api.saveSettings({ ...settings, [field.key]: Number(text) });
            setSaved(field.key);
            onSaved();
        } catch (error) {
            setFailed({ key: field.key, message: error instanceof Error ? error.message : String(error) });
        } finally {
            setSaving(null);
        }
    };
    return (
        <form className="card settings-rows" onSubmit={(event: FormEvent) => event.preventDefault()} noValidate>
            {FIELDS.map((field) => {
                const error = errorOf(field) ?? (failed?.key === field.key ? failed.message : null);
                const id = `setting-${field.key}`;
                return (
                    <div className="setting-row" key={field.key}>
                        <div className="setting-text">
                            {/* The help is a tooltip on the label; only an error takes a line. */}
                            <label className="setting-label" htmlFor={id} title={field.help}>
                                {field.label}
                            </label>
                            {error ? (
                                <span className="setting-help setting-error" id={`${id}-help`}>
                                    <IconCircleAlert size={13} />
                                    {error}
                                </span>
                            ) : (
                                <span className="visually-hidden" id={`${id}-help`}>
                                    {field.help}
                                </span>
                            )}
                        </div>
                        <span className="setting-control">
                            <span className="setting-state" aria-live="polite">
                                {saving === field.key ? <Spinner size={12} /> : saved === field.key && !error ? (
                                    <span className="saved">
                                        <IconCheck size={14} />
                                        Saved
                                    </span>
                                ) : null}
                            </span>
                            <span className={error ? "input-unit invalid" : "input-unit"}>
                                <input
                                    id={id}
                                    className="input num"
                                    type="number"
                                    inputMode="numeric"
                                    min={field.min}
                                    max={field.max}
                                    step={1}
                                    value={values[field.key]}
                                    onChange={(event) => {
                                        // An edit clears "Saved" at once; while the value is invalid only the error shows.
                                        if (saved === field.key) setSaved(null);
                                        if (failed?.key === field.key) setFailed(null);
                                        setValues({ ...values, [field.key]: event.target.value });
                                    }}
                                    onBlur={() => void commit(field)}
                                    onKeyDown={(event) => {
                                        if (event.key === "Enter") void commit(field);
                                        if (event.key === "Escape") {
                                            event.preventDefault();
                                            setFailed(null);
                                            setValues({ ...values, [field.key]: String(settings[field.key]) });
                                        }
                                    }}
                                    aria-invalid={error ? true : undefined}
                                    aria-describedby={`${id}-help`}
                                />
                                <span className="unit">{field.unit}</span>
                            </span>
                        </span>
                    </div>
                );
            })}
        </form>
    );
}

const MODES: { value: StorageMode; label: string; title: string }[] = [
    { value: "local", label: "Local", title: "Only on the data disk. Files already in the bucket are copied back." },
    { value: "both", label: "Both", title: "On the data disk and, encrypted, in the bucket." },
    { value: "cloud", label: "Cloud", title: "Only in the bucket, once each upload is confirmed. Frees the data disk." },
];

interface TextField {
    key: "endpoint" | "bucket" | "region" | "prefix";
    label: string;
    help: string;
    placeholder: string;
}

const TEXT_FIELDS: TextField[] = [
    { key: "endpoint", label: "Endpoint", help: "The S3 endpoint of any S3-compatible service.", placeholder: "https://s3.us-west-004.backblazeb2.com" },
    { key: "bucket", label: "Bucket", help: "A private bucket for mirrorwatch's files.", placeholder: "my-mirrorwatch-archive" },
    { key: "region", label: "Region", help: "The region the endpoint signs for.", placeholder: "us-west-004" },
    { key: "prefix", label: "Prefix", help: "The folder in the bucket the files go under. Empty for the bucket's root.", placeholder: "mirrorwatch" },
];

/** Release and model files can live on the data disk, in an S3-compatible bucket, or both. Git mirrors stay on the disk. */
function StorageSection() {
    const read = useApi<Storage>(api.storage, 15_000);
    return (
        <section className="settings-group" aria-labelledby="storage-settings">
            <h2 className="section-title" id="storage-settings">
                Storage
            </h2>
            <p className="setting-help">
                Where kept release and model files live. Files go to the bucket encrypted with your archive key. Git mirrors always stay on the data disk.
            </p>
            {read.error && !read.data ? (
                <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />
            ) : read.data ? (
                <>
                    <StorageForm storage={read.data} onSaved={read.reload} />
                    <StorageStatus storage={read.data} />
                </>
            ) : (
                <div className="card settings-rows" aria-busy="true">
                    {[0, 1, 2].map((row) => (
                        <div className="setting-row" key={row}>
                            <Skeleton width={160} />
                            <Skeleton width={220} height={28} />
                        </div>
                    ))}
                </div>
            )}
        </section>
    );
}

interface Draft {
    mode: StorageMode;
    endpoint: string;
    bucket: string;
    region: string;
    prefix: string;
    upload_mbps: string;
}

function toDraft(settings: StorageSettings): Draft {
    return {
        mode: settings.mode,
        endpoint: settings.endpoint ?? "",
        bucket: settings.bucket ?? "",
        region: settings.region ?? "",
        prefix: settings.prefix,
        upload_mbps: String(settings.upload_mbps),
    };
}

/** Saves all storage settings at once, after the service tests the bucket with a small encrypted object. */
function StorageForm({ storage, onSaved }: { storage: Storage; onSaved: () => void }) {
    const [draft, setDraft] = useState(() => toDraft(storage.settings));
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [failed, setFailed] = useState<string | null>(null);
    const original = toDraft(storage.settings);
    const changed = (Object.keys(draft) as (keyof Draft)[]).some((key) => draft[key] !== original[key]);
    const limitText = draft.upload_mbps.trim();
    const limit = Number(limitText);
    const limitError = limitText !== "" && Number.isInteger(limit) && limit >= 0 && limit <= 100_000 ? null : "Use a whole number, 0–100000";
    const noBucket = draft.endpoint.trim() === "" && draft.bucket.trim() === "" && draft.region.trim() === "";
    const modeError = draft.mode !== "local" && noBucket ? "Set up a bucket first" : null;
    const secretsMissing = !storage.secrets.access_key_id || !storage.secrets.secret_access_key || !storage.secrets.archive_key;
    // Uploaded files pin the endpoint, bucket and prefix. The bucket can still be cleared once
    // the data disk holds every file again, which the service checks too.
    const pinnedFields = storage.locked && storage.copies.cloud_only > 0;
    useEffect(() => {
        if (!saved) return;
        const timer = window.setTimeout(() => setSaved(false), 2500);
        return () => window.clearTimeout(timer);
    }, [saved]);
    const edit = (change: Partial<Draft>) => {
        setSaved(false);
        setFailed(null);
        setDraft({ ...draft, ...change });
    };
    const save = async (event: FormEvent) => {
        event.preventDefault();
        if (!changed || saving || limitError || modeError) return;
        setSaving(true);
        setFailed(null);
        try {
            await api.saveStorage({ ...draft, upload_mbps: limit });
            setSaved(true);
            onSaved();
            void refreshOverview();
        } catch (error) {
            setFailed(error instanceof Error ? error.message : String(error));
        } finally {
            setSaving(false);
        }
    };
    return (
        <form className="card settings-rows" onSubmit={(event) => void save(event)} noValidate>
            <div className="setting-row">
                <div className="setting-text">
                    <span className="setting-label" title="Which copies of each kept file to keep.">
                        Keep files
                    </span>
                    {modeError ? (
                        <span className="setting-help setting-error">
                            <IconCircleAlert size={13} />
                            {modeError}
                        </span>
                    ) : null}
                </div>
                <Segmented label="Keep files" value={draft.mode} options={MODES} onChange={(mode) => edit({ mode })} size="sm" />
            </div>
            {TEXT_FIELDS.map((field) => {
                const id = `storage-${field.key}`;
                const pinned = pinnedFields && field.key !== "region";
                return (
                    <div className="setting-row" key={field.key}>
                        <div className="setting-text">
                            <label className="setting-label" htmlFor={id} title={field.help}>
                                {field.label}
                            </label>
                            <span className="visually-hidden" id={`${id}-help`}>
                                {field.help}
                            </span>
                        </div>
                        <input
                            id={id}
                            className="input setting-text-input"
                            type="text"
                            spellCheck={false}
                            autoComplete="off"
                            placeholder={field.placeholder}
                            value={draft[field.key]}
                            disabled={pinned}
                            title={pinned ? "Some files are only in the bucket, so this can't change." : undefined}
                            onChange={(event) => edit({ [field.key]: event.target.value })}
                            aria-describedby={`${id}-help`}
                        />
                    </div>
                );
            })}
            <div className="setting-row">
                <div className="setting-text">
                    <label className="setting-label" htmlFor="storage-upload" title="The most an upload sends at once. 0 for no limit.">
                        Upload limit
                    </label>
                    {limitError ? (
                        <span className="setting-help setting-error" id="storage-upload-help">
                            <IconCircleAlert size={13} />
                            {limitError}
                        </span>
                    ) : null}
                </div>
                <span className={limitError ? "input-unit invalid" : "input-unit"}>
                    <input
                        id="storage-upload"
                        className="input num"
                        type="number"
                        inputMode="numeric"
                        min={0}
                        max={100_000}
                        step={1}
                        value={draft.upload_mbps}
                        onChange={(event) => edit({ upload_mbps: event.target.value })}
                        aria-invalid={limitError ? true : undefined}
                    />
                    <span className="unit">Mbit/s</span>
                </span>
            </div>
            <div className="setting-row storage-actions">
                <div className="setting-text">
                    {failed ? (
                        <span className="setting-help setting-error" role="alert">
                            <IconCircleAlert size={13} />
                            {failed}
                        </span>
                    ) : pinnedFields ? (
                        <span className="setting-help">Some files are only in the bucket, so the endpoint, bucket and prefix stay as they are.</span>
                    ) : storage.locked ? (
                        <span className="setting-help">Files are in the bucket. Clear the endpoint, bucket and region to stop using it; another bucket can't be set while files are uploaded.</span>
                    ) : secretsMissing ? (
                        <span className="setting-help">Set the S3 keys and the archive key in mirrorwatch.env before using a bucket.</span>
                    ) : (
                        <span className="setting-help">Saving tests the bucket with a small encrypted file first.</span>
                    )}
                </div>
                <span className="setting-control">
                    <span className="setting-state" aria-live="polite">
                        {saving ? (
                            <Spinner size={12} />
                        ) : saved ? (
                            <span className="saved">
                                <IconCheck size={14} />
                                Saved
                            </span>
                        ) : null}
                    </span>
                    <button className="btn primary sm" type="submit" disabled={!changed || saving || Boolean(limitError) || Boolean(modeError)}>
                        Save
                    </button>
                </span>
            </div>
        </form>
    );
}

function StorageStatus({ storage }: { storage: Storage }) {
    const { copies, secrets } = storage;
    const yes = (set: boolean) => (set ? "set" : "not set");
    return (
        <div className="card settings-rows storage-status">
            <div className="setting-row">
                <span className="setting-label">Copies</span>
                <span className="storage-copies">
                    {formatCount(copies.local_only)} on disk only · {formatCount(copies.both)} on both · {formatCount(copies.cloud_only)} in the bucket only
                    {copies.missing > 0 ? ` · ${formatCount(copies.missing)} missing` : ""}
                </span>
            </div>
            <div className="setting-row">
                <span className="setting-label">Space</span>
                <span className="storage-copies">
                    {formatBytes(copies.local_bytes)} on disk · {formatBytes(copies.cloud_bytes)} in the bucket
                </span>
            </div>
            <div className="setting-row">
                <span className="setting-label" title="Set in mirrorwatch.env. Their values never leave the server.">
                    Secrets
                </span>
                <span className="storage-copies">
                    S3 keys {yes(secrets.access_key_id && secrets.secret_access_key)} · archive key {storage.key_id ? <code>{storage.key_id}</code> : yes(secrets.archive_key)}
                </span>
            </div>
            {storage.checked_at ? (
                <div className="setting-row">
                    <span className="setting-label" title="The bucket is listed, and the database copied there, once a day.">
                        Last checked
                    </span>
                    <When at={storage.checked_at} />
                </div>
            ) : null}
            {storage.problem ? (
                <div className="setting-row">
                    <span className="setting-label">Problem</span>
                    <span className="setting-help setting-error storage-problem">
                        <IconCircleAlert size={13} />
                        {storage.problem}
                    </span>
                </div>
            ) : null}
        </div>
    );
}
