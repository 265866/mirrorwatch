// What each answer must hold before the page takes it, for the types in types.ts.
import { about, flag, list, nullable, number, object, optional, type Shape, text, time, word } from "./shape";
import type { Alert, AlertCard, AlertPart, Alerts, BlobView, Commit, CompareView, ItemDetail, ItemSummary, Kind, Log, Lookup, ModelFile, Overview, Pass, Patch, RefState, Release, RequestedCheck, Resolved, Rewrite, Severity, Snapshot, Storage, StoredFile, TreeEntry, Watchlist, WatchlistEntry } from "./types";

const kind = word<Kind>(["github", "huggingface"]);

const rewrite = object<Rewrite>({ ref: text, from: text, to: text, snapshot: text, at: time });

const itemFields: { [K in keyof ItemSummary]-?: Shape<ItemSummary[K]> } = {
    key: text,
    kind,
    name: text,
    note: nullable(text),
    watched: flag,
    // A state from a newer service is shown by its own name.
    availability: text,
    availability_detail: nullable(text),
    availability_changed_at: nullable(time),
    last_checked_at: nullable(time),
    last_success_at: nullable(time),
    consecutive_failures: number,
    failing_since: nullable(time),
    last_error: nullable(text),
    versions: number,
    files: number,
    newest_snapshot: nullable(text),
    stored_bytes: number,
    git_bytes: number,
    rewritten: nullable(rewrite),
};

const pass = object<Pass>({ id: number, started_at: time, finished_at: nullable(time), items: nullable(number), failures: nullable(number) });

export const overview = object<Overview>({
    items: list(object<ItemSummary>(itemFields)),
    disk: object({ free_bytes: number, total_bytes: number, data_bytes: number, min_free_gb: number, reserve_gb: number }),
    last_pass: nullable(pass),
    next_pass_at: nullable(time),
    interval_minutes: number,
    version: text,
});

const snapshot = object<Snapshot>({
    name: text,
    taken_at: time,
    changes: list(object({ ref: text, oid: nullable(text), previous_oid: nullable(text), forced: flag })),
});

const storedFields: { [K in keyof StoredFile]-?: Shape<StoredFile[K]> } = { sha256: text, size: number, stored_size: number, compressed: flag };

const release = object<Release>({
    id: number,
    tag_name: text,
    name: nullable(text),
    body: nullable(text),
    draft: flag,
    prerelease: flag,
    published_at: nullable(text),
    assets: list(object({ ...storedFields, id: number, name: text })),
});

type GithubItem = Extract<ItemDetail, { kind: "github" }>;
type ModelItem = Extract<ItemDetail, { kind: "huggingface" }>;

const requestedChecks = list(object<RequestedCheck>({ request: number, availability: text, consecutive_failures: number, recovered: flag, copied: flag }));
export const checkRequest = object<{ request: number }>({ request: number });

const githubItem = object<GithubItem>({ ...itemFields, kind: word(["github"]), releases_kept: flag, default_branch: nullable(text), snapshots: list(snapshot), releases: list(release), requested_checks: requestedChecks });
const modelItem = object<ModelItem>({
    ...itemFields,
    kind: word(["huggingface"]),
    revisions: list(object({ revision: text, first_seen_at: time, completed_at: nullable(time), files: list(object<ModelFile>({ ...storedFields, path: text })) })),
    requested_checks: requestedChecks,
});

export const itemDetail = (wanted: Kind, name: string): Shape<ItemDetail> =>
    about<ItemDetail>(wanted === "github" ? githubItem : modelItem, name, (item) => item.name === name && item.key === `${wanted}:${name}`);

export const refs = list(object<RefState>({ ref: text, oid: text, snapshot: text }));
const treeEntry = object<TreeEntry>({ name: text, path: text, type: word(["tree", "blob", "commit"], "blob"), size: nullable(number) });
const blobView = object<BlobView>({ path: text, size: number, binary: flag, text: nullable(text), truncated: flag });
/** The service leaves out slashes around a path. */
const bare = (path: string) => path.replace(/^\/+|\/+$/g, "");
export const tree = (path: string) => about(list(treeEntry), path || "the top folder", (entries) => entries.every((entry) => entry.path === (bare(path) ? `${bare(path)}/${entry.name}` : entry.name)));
export const blob = (path: string) => about(blobView, path, (file) => file.path === bare(path));

// An author can give a commit any date, even one that is none, so one such commit must not hide the others.
const commit = object<Commit>({ oid: text, parents: list(text), author: text, authored_at: text, subject: text });

export const log = object<Log>({ commits: list(commit), more: flag });
const patchFields = { commit: nullable(commit), patch: text, truncated: flag };
export const patch = object<Patch>(patchFields);
export const compare = object<CompareView>({ ...patchFields, removed: list(commit), added: list(commit), more: flag });
export const resolved = object<Resolved>({ oid: text });

const watchlistEntry = object<WatchlistEntry>({ kind, name: text, note: nullable(text), releases: flag });
export const addedEntry = (entry: WatchlistEntry) => about(watchlistEntry, entry.name, (added) => added.kind === entry.kind && added.name === entry.name);
export const watchlist = object<Watchlist>({
    entries: list(watchlistEntry),
    settings: object({ interval_minutes: number, min_free_gb: number, reserve_gb: number, zstd_level: number, parallel_checks: number }),
});

export const storage = object<Storage>({
    settings: object({ mode: word(["local", "both", "cloud"]), endpoint: nullable(text), bucket: nullable(text), region: nullable(text), prefix: text, upload_mbps: number }),
    secrets: object({ access_key_id: flag, secret_access_key: flag, archive_key: flag }),
    key_id: nullable(text),
    locked: flag,
    copies: object({ local_only: number, both: number, cloud_only: number, missing: number, local_bytes: number, cloud_bytes: number }),
    problem: nullable(text),
    checked_at: nullable(time),
});

const partFields = {
    text: object<AlertPart>({ type: word(["text"]), text }),
    code: object<AlertPart>({ type: word(["code"]), text }),
    link: object<AlertPart>({ type: word(["link"]), label: text, url: text }),
    time: object<AlertPart>({ type: word(["time"]), at: time }),
    // One a newer service made: its text, if it has any.
    other: (value: unknown): AlertPart => ({ type: "text", text: String((value as { text?: unknown }).text ?? "") }),
};
const partType = object<{ type: keyof typeof partFields }>({ type: word(["text", "code", "link", "time", "other"], "other") });
const alertPart: Shape<AlertPart> = (value, at) => partFields[partType(value, at).type](value, at);

const alertCard = object<AlertCard>({
    severity: word<Severity>(["critical", "warning", "recovered", "info"], "info"),
    title: text,
    description: text,
    fields: list(object({ name: text, value: list(alertPart), dashboard: optional(object({ label: text, path: text })) })),
});

export const alerts = object<Alerts>({
    alerts: list(object<Alert>({ id: number, item_key: nullable(text), created_at: time, message: text, delivered_at: nullable(time), card: nullable(alertCard) })),
    seen_through: number,
});
export const alertsSeen = object<{ seen_through: number }>({ seen_through: number });

const presence = word(["found", "missing", "unknown"], "unknown");
export const lookup = object<Lookup>({ github: presence, huggingface: presence });
