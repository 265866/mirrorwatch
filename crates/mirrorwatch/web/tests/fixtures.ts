import type { ItemSummary, Overview, RequestedCheck, Storage, Watchlist } from "../src/api/types";

export const ITEM = {
    key: "github:owner/tool",
    kind: "github",
    name: "owner/tool",
    note: "A tool",
    watched: true,
    availability: "available",
    availability_detail: null,
    availability_changed_at: null,
    consecutive_failures: 0,
    failing_since: null,
    last_error: null,
    last_checked_at: "2026-12-01T00:00:00Z",
    last_success_at: "2026-12-01T00:00:00Z",
    git_bytes: 1000,
    stored_bytes: 500,
    versions: 2,
    files: 1,
    newest_snapshot: "20261201T000000Z",
    rewritten: null,
} as unknown as ItemSummary;

export const OVERVIEW = {
    version: "1.2.3",
    items: [ITEM],
    disk: { total_bytes: 100e9, free_bytes: 60e9, data_bytes: 1e9, min_free_gb: 5, reserve_gb: 1 },
    last_pass: null,
    next_pass_at: null,
    interval_minutes: 60,
} as unknown as Overview;

export const WATCHLIST = {
    entries: [{ kind: "github", name: "owner/tool", note: "A tool", releases: true }],
    settings: { interval_minutes: 60, min_free_gb: 5, reserve_gb: 1, zstd_level: 3, parallel_checks: 4 },
} as Watchlist;

export const STORAGE: Storage = {
    settings: { mode: "local", endpoint: null, bucket: null, region: null, prefix: "mirrorwatch", upload_mbps: 0 },
    secrets: { access_key_id: true, secret_access_key: true, archive_key: true },
    key_id: null,
    locked: false,
    copies: { local_only: 1, both: 0, cloud_only: 0, missing: 0, local_bytes: 500, cloud_bytes: 0 },
    problem: null,
    checked_at: null,
};

export const DETAIL = { ...ITEM, releases_kept: true, default_branch: "refs/heads/main", snapshots: [], releases: [], requested_checks: [] };

/** How the check for `request` ended: it worked, and found nothing new. */
export const checked = (request: number): RequestedCheck => ({ request, availability: "available", consecutive_failures: 0, recovered: false, copied: false });

/** A second watched item, in what the service lists. */
export const TWO: Watchlist = { ...WATCHLIST, entries: [...WATCHLIST.entries, { kind: "github", name: "owner/other", note: "Another", releases: true }] };

export const alert = (id: number) => ({ id, item_key: null, created_at: "2026-12-01T00:00:00Z", message: `Notice ${id}`, delivered_at: null, card: null });
