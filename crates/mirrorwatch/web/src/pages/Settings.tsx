import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api/client";
import type { Settings, Watchlist } from "../api/types";
import { IconCheck, IconCircleAlert } from "../components/icons";
import { Page, ThemeSwitch } from "../components/Shell";
import { ErrorState, Skeleton, Spinner } from "../components/ui";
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
                        <ThemeSwitch />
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
