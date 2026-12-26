import { Badge, formatBytes, formatNumber, MetaRow, NumberField, Page, RelativeTime, SaveBar, Section, SegmentedControl, SettingRow, Skeleton, TextField, ThemeSwitch, useUnsavedGuard } from "pergola";
import type { FormEvent } from "react";
import type { Settings, Storage, StorageMode } from "../api/types";
import { retryOf } from "../lib/data";
import { NO_DRAFT, saveNumber, typeNumber, useNumbers } from "../lib/numbers";
import { useOnLeave } from "../lib/session";
import { discardStorage, editStorage, readWhole, saveStorage, storage as storageResource, useStorageDraft } from "../lib/storage";
import { useWatchlist } from "../lib/watches";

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
    { key: "min_free_gb", label: "Alert below", help: "Sends one alert when free disk space drops below this.", min: 0, unit: "GB free" },
    { key: "reserve_gb", label: "Keep in reserve", help: "Skips a download that would leave less than this free.", min: 0, unit: "GB" },
    { key: "zstd_level", label: "Compression", help: "zstd level for kept files, 1 to 19. Higher is smaller and slower.", min: 1, max: 19, unit: "level" },
    { key: "parallel_checks", label: "Check at once", help: "How many items a pass checks at the same time. More finishes a pass sooner and uses more network and disk.", min: 1, max: 16, unit: "items" },
];

export function SettingsPage() {
    const read = useWatchlist();
    return (
        <Page title="Settings" updatedAt={read.updatedAt} refreshError={read.error} refreshing={read.loading} onRefresh={read.reload}>
            <Section title="Checks" loading={read.loading} skeleton={<RowsSkeleton rows={FIELDS.length} />} error={read.error} onRetry={retryOf(read)}>
                {read.data ? <ServiceSettings settings={read.data.settings} /> : null}
            </Section>
            <StorageSection />
            {/* A wide screen has the theme button in the sidebar. A phone has no sidebar. */}
            <div className="phone-only">
                <Section title="This browser">
                    <SettingRow label="Theme" description="System follows your device.">
                        <ThemeSwitch look="labels" />
                    </SettingRow>
                </Section>
            </div>
        </Page>
    );
}

function RowsSkeleton({ rows }: { rows: number }) {
    return Array.from({ length: rows }, (_, index) => (
        <div className="setting-skeleton" key={index}>
            <Skeleton width={160} />
            <Skeleton width={140} height={28} />
        </div>
    ));
}

/**
 * Each number saves on its own when it is left or on Enter, and says "Saved" beside its name. What was
 * typed, and why a save failed, are still there after a visit to another page.
 */
function ServiceSettings({ settings }: { settings: Settings }) {
    const drafts = useNumbers(settings);
    return FIELDS.map(({ key, label, help, min, max, unit }) => {
        const { text, sent, saved, error } = drafts[key] ?? NO_DRAFT;
        const known = String(sent?.value ?? settings[key]);
        return (
            <SettingRow key={key} label={label} description={help} state={sent ? "saving" : saved ? "saved" : "idle"} error={error}>
                <NumberField
                    value={text ?? known}
                    savedValue={known}
                    onValueChange={(typed) => typeNumber(key, typed)}
                    onCommit={(value) => saveNumber(key, label, value)}
                    min={min}
                    max={max}
                    integer
                    unit={unit}
                />
            </SettingRow>
        );
    });
}

const MODES: { value: StorageMode; label: string; help: string }[] = [
    { value: "local", label: "Local", help: "Only on the data disk. Files already in the bucket are copied back." },
    { value: "both", label: "Both", help: "On the data disk and, encrypted, in the bucket." },
    { value: "cloud", label: "Cloud", help: "Only in the bucket, once each upload is confirmed. Frees the data disk." },
];

const TEXT_FIELDS: { key: "endpoint" | "bucket" | "region" | "prefix"; label: string; help: string; placeholder: string }[] = [
    { key: "endpoint", label: "Endpoint", help: "The S3 endpoint of any S3-compatible service.", placeholder: "https://s3.us-west-004.backblazeb2.com" },
    { key: "bucket", label: "Bucket", help: "A private bucket for mirrorwatch's files.", placeholder: "my-mirrorwatch-archive" },
    { key: "region", label: "Region", help: "The region the endpoint signs for.", placeholder: "us-west-004" },
    { key: "prefix", label: "Prefix", help: "The folder in the bucket the files go under. Empty for the bucket's root.", placeholder: "mirrorwatch" },
];

/** Release and model files can live on the data disk, in an S3-compatible bucket, or both. Git mirrors stay on the disk. */
function StorageSection() {
    const read = storageResource.use();
    return (
        <>
            <Section title="Storage" loading={read.loading} skeleton={<RowsSkeleton rows={3} />} error={read.error} onRetry={retryOf(read)}>
                {read.data ? <StorageForm storage={read.data} /> : null}
            </Section>
            {read.data ? <StorageStatus storage={read.data} /> : null}
        </>
    );
}

/** What saving will do, or what stands in its way before a bucket can be used. */
function storageHint(storage: Storage) {
    const { access_key_id, secret_access_key, archive_key } = storage.secrets;
    if (storage.locked && storage.copies.cloud_only === 0)
        return "Files are in the bucket. Clear the endpoint, bucket and region to stop using it; another bucket can't be set while files are uploaded.";
    if (!storage.locked && !(access_key_id && secret_access_key && archive_key)) return "Set the S3 keys and the archive key in mirrorwatch.env before using a bucket.";
    return "Saving tests the bucket with a small encrypted file first.";
}

const MOST_MBPS = 100_000;

/** Saves all storage settings at once, after the service tests the bucket with a small encrypted object. */
function StorageForm({ storage }: { storage: Storage }) {
    const { draft, changed, saving, error } = useStorageDraft(storage.settings);
    useUnsavedGuard(changed, { what: "the new storage settings" });
    // Leaving asks first, so what is left behind was given up. A save goes on, and says how it ended.
    useOnLeave("/settings", discardStorage);
    const edit = (change: Parameters<typeof editStorage>[1]) => editStorage(storage.settings, change);
    const limit = readWhole(draft.upload_mbps, MOST_MBPS);
    const noBucket = draft.endpoint.trim() === "" && draft.bucket.trim() === "" && draft.region.trim() === "";
    const modeError = draft.mode !== "local" && noBucket ? "Set up a bucket first" : undefined;
    // Uploaded files pin the endpoint, bucket and prefix. The bucket can still be cleared once
    // the data disk holds every file again, which the service checks too.
    const pinned = storage.locked && storage.copies.cloud_only > 0;
    // "1e2" becomes "100" once it is left, since the field itself reads digits only.
    const tidyLimit = () => {
        if (limit !== null && String(limit) !== draft.upload_mbps) edit({ upload_mbps: String(limit) });
    };
    const save = (event: FormEvent) => {
        event.preventDefault();
        if (changed && limit !== null && !modeError) saveStorage(storage.settings, draft, limit);
    };
    return (
        <form id="storage-form" onSubmit={save} onBlur={tidyLimit} noValidate>
            <p className="section-note">Where kept release and model files live. Files go to the bucket encrypted with your archive key. Git mirrors always stay on the data disk.</p>
            <SettingRow label="Keep files" description={MODES.find(({ value }) => value === draft.mode)?.help} error={modeError}>
                <SegmentedControl label="Keep files" value={draft.mode} options={MODES} onChange={(mode) => edit({ mode })} />
            </SettingRow>
            {TEXT_FIELDS.map(({ key, label, help, placeholder }) => (
                <SettingRow key={key} label={label} description={help}>
                    <div className="wide-field">
                        <TextField
                            mono
                            autoComplete="off"
                            placeholder={placeholder}
                            value={draft[key]}
                            lockedReason={pinned && key !== "region" ? "Some files are only in the bucket, so this can't change." : undefined}
                            onValueChange={(value) => edit({ [key]: value })}
                        />
                    </div>
                </SettingRow>
            ))}
            <SettingRow label="Upload limit" description="The most an upload sends at once. 0 for no limit.">
                <NumberField value={draft.upload_mbps} onValueChange={(value) => edit({ upload_mbps: value })} min={0} max={MOST_MBPS} integer unit="Mbit/s" />
            </SettingRow>
            <p className="section-note">{storageHint(storage)}</p>
            <SaveBar
                open={changed || saving}
                placement="inline"
                form="storage-form"
                status={changed ? "Not saved yet" : "Saving"}
                busy={saving}
                error={error}
                disabledReason={modeError ?? (limit !== null ? undefined : "The upload limit isn't a whole number from 0 to 100000")}
                onDiscard={discardStorage}
            />
        </form>
    );
}

function StorageStatus({ storage }: { storage: Storage }) {
    const { copies, secrets } = storage;
    const set = (yes: boolean) => (yes ? "set" : "not set");
    return (
        <Section title="Kept files">
            <SettingRow label="Copies">
                <MetaRow className="fact">
                    <span>{formatNumber(copies.local_only)} on disk only</span>
                    <span>{formatNumber(copies.both)} on both</span>
                    <span>{formatNumber(copies.cloud_only)} in the bucket only</span>
                    {copies.missing > 0 ? <span>{formatNumber(copies.missing)} missing</span> : null}
                </MetaRow>
            </SettingRow>
            <SettingRow label="Space">
                <MetaRow className="fact">
                    <span>{formatBytes(copies.local_bytes)} on disk</span>
                    <span>{formatBytes(copies.cloud_bytes)} in the bucket</span>
                </MetaRow>
            </SettingRow>
            <SettingRow label="Secrets" description="Set in mirrorwatch.env. Their values never leave the server.">
                <MetaRow className="fact">
                    <span>S3 keys {set(secrets.access_key_id && secrets.secret_access_key)}</span>
                    <span>archive key {storage.key_id ? <Badge mono>{storage.key_id}</Badge> : set(secrets.archive_key)}</span>
                </MetaRow>
            </SettingRow>
            {storage.checked_at ? (
                <SettingRow label="Last checked" description="The bucket is listed, and the database copied there, once a day.">
                    <RelativeTime className="fact" at={storage.checked_at} />
                </SettingRow>
            ) : null}
            {storage.problem ? (
                <SettingRow label="Problem" error={storage.problem}>
                    {null}
                </SettingRow>
            ) : null}
        </Section>
    );
}
