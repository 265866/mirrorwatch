// The JSON the service's `/api` returns and accepts. `crates/mirrorwatch_core/src/web_api.rs`
// is the other side; change both together.

export type Kind = "github" | "huggingface";
/** A newer service may send another word, which is shown as it is. */
export type Availability = "unknown" | "available" | "taken_down" | "gone" | (string & {});

/** One watched item, as the overview and the item page show it. */
export interface ItemSummary {
    /** `github:owner/name` or `huggingface:owner/name`. */
    key: string;
    kind: Kind;
    /** `owner/name`. */
    name: string;
    note: string | null;
    /** False once the item leaves the watchlist; its copies stay. */
    watched: boolean;
    availability: Availability;
    /** The reason or notice link a takedown came with. */
    availability_detail: string | null;
    availability_changed_at: string | null;
    last_checked_at: string | null;
    /** The last check that found the item up and kept what changed. */
    last_success_at: string | null;
    consecutive_failures: number;
    /** When the current run of failed checks began; null unless the last check failed. */
    failing_since: string | null;
    last_error: string | null;
    /** Git snapshots for a repository, revisions for a model. */
    versions: number;
    /** Release files for a repository, model files for a model. */
    files: number;
    /** The name of a repository's newest snapshot; null for a model or before the first copy. */
    newest_snapshot: string | null;
    /** Bytes the item's stored files take on disk, compressed. Git data isn't counted. */
    stored_bytes: number;
    /** Bytes the repository's git mirror takes, measured after each sync; 0 for a model or before the first copy. */
    git_bytes: number;
    /** The newest force-push, or tag moved off its history, among the item's refs; null when none. */
    rewritten: Rewrite | null;
}

export interface Rewrite {
    /** `refs/heads/master`. */
    ref: string;
    /** What the ref named before (`previous_oid`), and after. */
    from: string;
    to: string;
    /** The snapshot that kept the new value, and when it was taken. */
    snapshot: string;
    at: string;
}

export interface Disk {
    free_bytes: number;
    total_bytes: number;
    /** Bytes under the data directory's `blobs/` and `git/`. */
    data_bytes: number;
    min_free_gb: number;
    reserve_gb: number;
}

export interface Pass {
    id: number;
    started_at: string;
    finished_at: string | null;
    items: number | null;
    failures: number | null;
}

/** `GET /api/overview` */
export interface Overview {
    items: ItemSummary[];
    disk: Disk;
    /** The newest pass, which may still be running. */
    last_pass: Pass | null;
    /** When the next pass starts, unless one is running or was asked for. */
    next_pass_at: string | null;
    interval_minutes: number;
    /** The running build's version. */
    version: string;
}

export interface RefChange {
    /** `refs/heads/main` or `refs/tags/v1.0`. */
    ref: string;
    /** The commit or tag it now names, or null when it was deleted upstream. */
    oid: string | null;
    /** What it named before this snapshot, or null when it's new here. */
    previous_oid: string | null;
    /** True when it moved to a commit that doesn't contain `previous_oid`: a force-push, or a tag moved off its history. */
    forced: boolean;
}

export interface Snapshot {
    /** Such as `20261201T184646Z`, or with `-001` when two shared a second. */
    name: string;
    taken_at: string;
    changes: RefChange[];
}

export interface StoredFile {
    sha256: string;
    size: number;
    stored_size: number;
    compressed: boolean;
}

export interface ReleaseAsset extends StoredFile {
    id: number;
    name: string;
}

export interface Release {
    id: number;
    tag_name: string;
    name: string | null;
    body: string | null;
    draft: boolean;
    prerelease: boolean;
    published_at: string | null;
    assets: ReleaseAsset[];
}

export interface ModelFile extends StoredFile {
    path: string;
}

export interface ModelRevision {
    revision: string;
    first_seen_at: string;
    /** Null while some of its files aren't kept yet. */
    completed_at: string | null;
    files: ModelFile[];
}

/** How a check that someone asked for ended. */
export interface RequestedCheck {
    /** The newest request it answers. It answers the older ones too, down to the check before it. */
    request: number;
    /** What the site last said when the check ended. */
    availability: Availability;
    /** Failed checks in a row when it ended, itself included; 0 when it worked. */
    consecutive_failures: number;
    /** It found the item up after it was down or failing. */
    recovered: boolean;
    /** It kept a new version or file. */
    copied: boolean;
}

/**
 * `GET /api/items/{kind}/{owner}/{name}`. Snapshots and revisions are newest first.
 * `requested_checks` are the last ten since the service started, oldest first.
 */
export type ItemDetail =
    | (ItemSummary & {
          kind: "github";
          releases_kept: boolean;
          /** The branch upstream's `HEAD` named at the last check, such as `refs/heads/main`. */
          default_branch: string | null;
          snapshots: Snapshot[];
          releases: Release[];
          requested_checks: RequestedCheck[];
      })
    | (ItemSummary & {
          kind: "huggingface";
          revisions: ModelRevision[];
          requested_checks: RequestedCheck[];
      });

/** A ref as it stood at a snapshot: `GET .../refs?snapshot=<name>`, or the newest without it. */
export interface RefState {
    ref: string;
    oid: string;
    /** The snapshot that kept this value. */
    snapshot: string;
}

/** `GET .../tree?oid=<commit>&path=<dir>`, with `path` empty for the root. */
export interface TreeEntry {
    name: string;
    path: string;
    type: "tree" | "blob" | "commit";
    /** Null for a directory or a submodule. */
    size: number | null;
}

/** `GET .../blob?oid=<commit>&path=<file>` */
export interface BlobView {
    path: string;
    size: number;
    /** True when the file holds a NUL byte in its first 8 KiB, so it isn't shown as text. */
    binary: boolean;
    /** The text, cut at 1 MiB; null for a binary file. */
    text: string | null;
    truncated: boolean;
}

export interface Commit {
    oid: string;
    parents: string[];
    author: string;
    authored_at: string;
    subject: string;
}

/** `GET .../log?oid=<commit>&skip=<n>[&path=<file or dir>]`: up to 50 commits, newest first; with `path`, only those that changed it. */
export interface Log {
    commits: Commit[];
    more: boolean;
}

/**
 * `GET .../commit?oid=<commit>` gives the commit's own changes against its first parent, and
 * `GET .../compare?from=<oid>&to=<oid>` the changes between two commits, such as a branch before
 * and after a force-push. `patch` is unified diff text for `@pierre/diffs`, cut at 2 MiB.
 */
export interface Patch {
    commit: Commit | null;
    patch: string;
    truncated: boolean;
}

/**
 * `GET .../compare?from=&to=`: the diff, plus the commits only `from` has (`removed`, such as
 * those a force-push dropped) and those only `to` has (`added`), each newest first and at most 50.
 */
export interface CompareView extends Patch {
    removed: Commit[];
    added: Commit[];
    /** True when either list was cut at 50. */
    more: boolean;
}

/** `GET .../resolve?rev=<4 to 40 hex digits>`: the full id of the one commit it starts. 404 when none, 400 when several. */
export interface Resolved {
    oid: string;
}

export interface WatchlistEntry {
    kind: Kind;
    name: string;
    note: string | null;
    /** GitHub only. */
    releases: boolean;
}

export interface Settings {
    interval_minutes: number;
    min_free_gb: number;
    reserve_gb: number;
    zstd_level: number;
    parallel_checks: number;
}

/** Which copies of each stored release or model file to keep. Git mirrors always stay on the data disk. */
export type StorageMode = "local" | "both" | "cloud";

/** The `[storage]` settings. Blank or null `endpoint`, `bucket` and `region` mean no bucket. */
export interface StorageSettings {
    mode: StorageMode;
    endpoint: string | null;
    bucket: string | null;
    region: string | null;
    prefix: string;
    /** Mbit/s, or 0 for no limit. */
    upload_mbps: number;
}

/** How many stored files have which copies. */
export interface CopyCounts {
    local_only: number;
    both: number;
    cloud_only: number;
    /** Recorded files neither the data disk nor the bucket holds. */
    missing: number;
    /** Bytes on the data disk, as stored. */
    local_bytes: number;
    /** Bytes of the encrypted objects in the bucket. */
    cloud_bytes: number;
}

/** `GET /api/storage` */
export interface Storage {
    settings: StorageSettings;
    /** Which secrets `mirrorwatch.env` sets. The values never leave the server. */
    secrets: { access_key_id: boolean; secret_access_key: boolean; archive_key: boolean };
    /** The archive key's id, when it's set and valid. */
    key_id: string | null;
    /** Files were uploaded, so the endpoint, bucket, prefix and key can't change. */
    locked: boolean;
    copies: CopyCounts;
    /** The last sync error, until a sync works. */
    problem: string | null;
    /** When the bucket was last listed and the database copied there. */
    checked_at: string | null;
}

/** `GET /api/watchlist` */
export interface Watchlist {
    entries: WatchlistEntry[];
    settings: Settings;
}

/** How much an alert asks for attention: critical (taken down, gone, low disk), warning (failing, force-pushed, configuration), recovered, or info. */
export type Severity = "critical" | "warning" | "recovered" | "info";

/** One piece of a field's value. A time is RFC 3339, for the dashboard's own formatter; Discord's `<t:…>` markup never reaches the API. */
export type AlertPart =
    | { type: "text"; text: string }
    | { type: "code"; text: string }
    | { type: "link"; label: string; url: string }
    | { type: "time"; at: string };

export interface AlertField {
    name: string;
    value: AlertPart[];
    /** A dashboard page that shows more, such as a force-push's compare view; absent when none. */
    dashboard?: { label: string; path: string };
}

/** An alert as the card Discord shows: a title, a Markdown description, then labelled fields. */
export interface AlertCard {
    severity: Severity;
    title: string;
    /** Markdown, or "". */
    description: string;
    fields: AlertField[];
}

export interface Alert {
    id: number;
    item_key: string | null;
    created_at: string;
    /** The card as plain Markdown; an alert from before cards has only this. */
    message: string;
    delivered_at: string | null;
    /** Null for an alert from before cards. */
    card: AlertCard | null;
}

/** `GET /api/alerts`: the newest 500, newest first, and the id of the newest alert seen on any device (0 when none). */
export interface Alerts {
    alerts: Alert[];
    seen_through: number;
}

/** Whether a name exists on a site: "unknown" when the site couldn't be asked (rate limit, network). */
export type Presence = "found" | "missing" | "unknown";

/** `GET /api/lookup?name=<owner/name>`: where the name exists, to pick the kind when adding. */
export interface Lookup {
    github: Presence;
    huggingface: Presence;
}

/** Every error answer: `{ "error": "..." }` with a 4xx or 5xx status. */
export interface ApiError {
    error: string;
}

/*
 * Requests that change something send `Content-Type: application/json` and the header
 * `X-Mirrorwatch: 1`; the service refuses them otherwise.
 *
 * GET    /api/overview
 * GET    /api/items/{kind}/{owner}/{name}
 * GET    /api/items/github/{owner}/{name}/refs[?snapshot=]
 * GET    /api/items/github/{owner}/{name}/tree?oid=&path=
 * GET    /api/items/github/{owner}/{name}/blob?oid=&path=
 * GET    /api/items/github/{owner}/{name}/raw?oid=&path=[&inline=1] download one file, or show it as text
 * GET    /api/items/github/{owner}/{name}/archive?oid=              download a .tar.gz of a commit
 * GET    /api/items/github/{owner}/{name}/bundle                    download a git bundle of every snapshot
 * GET    /api/items/github/{owner}/{name}/log?oid=&skip=[&path=]
 * GET    /api/items/github/{owner}/{name}/commit?oid=
 * GET    /api/items/github/{owner}/{name}/compare?from=&to=         CompareView
 * GET    /api/items/github/{owner}/{name}/resolve?rev=
 * GET    /api/blobs/{sha256}?name=<file name>[&inline=1]           a stored release or model file
 * GET    /api/items/github/{owner}/{name}/releases/{id}/archive     download a .tar of the release's kept files
 * GET    /api/items/huggingface/{owner}/{name}/revisions/{revision}/archive
 *                                                                  download a .tar of the revision's kept files, at their paths
 * GET    /api/lookup?name=<owner/name>                             Lookup
 * GET    /api/alerts                                               Alerts
 * PUT    /api/alerts/seen                { through }               move the shared seen marker forward to alert id `through`;
 *                                                                  never back, never past the newest: { seen_through }
 * GET    /api/passes
 * POST   /api/passes                                               start a pass now: 202
 * POST   /api/items/{kind}/{owner}/{name}/check                    check this one item now: 202 { request };
 *                                                                  the item's `requested_checks` say how it ended,
 *                                                                  and its `last_checked_at` moves then
 * GET    /api/watchlist
 * POST   /api/watchlist                  WatchlistEntry             add: 201
 * PUT    /api/watchlist/{kind}/{owner}/{name}  { note, releases }   edit
 * DELETE /api/watchlist/{kind}/{owner}/{name}                       stop watching; copies stay
 * PUT    /api/settings                   Settings
 * GET    /api/storage                                              Storage
 * PUT    /api/storage                    StorageSettings            tested with a small encrypted object first; 400 when it fails,
 *                                                                  409 when it would orphan uploaded files
 */
