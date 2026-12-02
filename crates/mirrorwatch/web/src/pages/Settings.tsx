import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api/client";
import type { Settings, Watchlist } from "../api/types";
import { IconCheck } from "../components/icons";
import { Page, ThemeSwitch } from "../components/Shell";
import { ErrorState, Skeleton, Spinner } from "../components/ui";
import { refreshOverview } from "../lib/overviewStore";
import { useAction, useApi } from "../lib/useApi";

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
];

type Values = Record<keyof Settings, string>;

function toValues(settings: Settings): Values {
    return {
        interval_minutes: String(settings.interval_minutes),
        min_free_gb: String(settings.min_free_gb),
        reserve_gb: String(settings.reserve_gb),
        zstd_level: String(settings.zstd_level),
    };
}

function rangeText(field: Field) {
    return field.max === undefined ? `${field.min} or more` : `${field.min}–${field.max}`;
}

export function SettingsPage() {
    const read = useApi<Watchlist>(api.watchlist);
    return (
        <Page title="Settings" width="narrow" updatedAt={read.updatedAt} refreshing={read.loading} onRefresh={read.reload}>
            <h1 className="page-title" tabIndex={-1}>
                Settings
            </h1>
            <section className="settings-group" aria-labelledby="service-settings">
                <h2 className="section-title" id="service-settings">
                    Service
                </h2>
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
            <section className="settings-group" aria-labelledby="display-settings">
                <h2 className="section-title" id="display-settings">
                    This browser
                </h2>
                <div className="card settings-rows">
                    <div className="setting-row">
                        <div className="setting-text">
                            <span className="setting-label">Theme</span>
                            <span className="setting-help">System follows your device.</span>
                        </div>
                        <ThemeSwitch />
                    </div>
                </div>
            </section>
        </Page>
    );
}

function SettingsForm({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
    const [values, setValues] = useState(() => toValues(settings));
    // The settings the form last showed. When a reload brings others, each field the user hasn't
    // edited takes the new value, and each edited one keeps the edit.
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
    const action = useAction();
    const [saved, setSaved] = useState(false);
    useEffect(() => {
        if (!saved) return;
        const timer = window.setTimeout(() => setSaved(false), 2500);
        return () => window.clearTimeout(timer);
    }, [saved]);
    const errors = Object.fromEntries(
        FIELDS.map((field) => {
            const text = values[field.key].trim();
            const value = Number(text);
            const ok = text !== "" && Number.isInteger(value) && value >= field.min && (field.max === undefined || value <= field.max);
            return [field.key, ok ? null : `Use a whole number, ${rangeText(field)}`];
        }),
    ) as Record<keyof Settings, string | null>;
    const valid = FIELDS.every((field) => errors[field.key] === null);
    const dirty = FIELDS.some((field) => values[field.key].trim() !== String(settings[field.key]));
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!valid || !dirty) return;
        const next: Settings = {
            interval_minutes: Number(values.interval_minutes),
            min_free_gb: Number(values.min_free_gb),
            reserve_gb: Number(values.reserve_gb),
            zstd_level: Number(values.zstd_level),
        };
        if (await action.run(() => api.saveSettings(next))) {
            setSaved(true);
            onSaved();
        }
    };
    return (
        <form className="card settings-rows" onSubmit={(event) => void submit(event)} noValidate>
            {FIELDS.map((field) => {
                const error = errors[field.key];
                const id = `setting-${field.key}`;
                return (
                    <div className="setting-row" key={field.key}>
                        <div className="setting-text">
                            <label className="setting-label" htmlFor={id}>
                                {field.label}
                            </label>
                            <span className={error ? "setting-help tone-danger" : "setting-help"} id={`${id}-help`}>
                                {error ?? field.help}
                            </span>
                        </div>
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
                                onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                                aria-invalid={error ? true : undefined}
                                aria-describedby={`${id}-help`}
                            />
                            <span className="unit">{field.unit}</span>
                        </span>
                    </div>
                );
            })}
            {dirty || saved || action.error ? (
                <div className="settings-footer">
                    {action.error ? <span className="form-error">{action.error}</span> : null}
                    {saved && !dirty ? (
                        <span className="saved" role="status">
                            <IconCheck size={14} />
                            Saved
                        </span>
                    ) : null}
                    {dirty ? (
                        <>
                            <button type="button" className="btn ghost" onClick={() => setValues(toValues(settings))}>
                                Reset
                            </button>
                            <button type="submit" className="btn primary" disabled={!valid || action.busy} title={valid ? undefined : "Fix the marked field first"}>
                                {action.busy ? <Spinner /> : null}
                                Save
                            </button>
                        </>
                    ) : null}
                </div>
            ) : null}
        </form>
    );
}
