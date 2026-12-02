const UNITS = ["B", "kB", "MB", "GB", "TB", "PB"];

/** Decimal units, as the service's `min_free_gb` and `reserve_gb` are. */
export function formatBytes(bytes: number) {
    if (bytes < 1000) return `${bytes} B`;
    let value = bytes;
    let unit = 0;
    while (value >= 1000 && unit < UNITS.length - 1) {
        value /= 1000;
        unit += 1;
    }
    return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${UNITS[unit]}`;
}

export function formatCount(value: number) {
    return value.toLocaleString("en-US");
}

export function plural(count: number, one: string, many = `${one}s`) {
    return `${formatCount(count)} ${count === 1 ? one : many}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const monthDayTime = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const monthDayYearTime = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
});
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const monthDayYear = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" });
const timeSeconds = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const full = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
});

function sameYear(date: Date, now: number) {
    return date.getFullYear() === new Date(now).getFullYear();
}

function relative(ms: number) {
    const seconds = Math.round(Math.abs(ms) / 1000);
    if (seconds < 60) return `${seconds} s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
    return `${Math.round(seconds / 3600)} h`;
}

/**
 * The one time format: "5 h ago" or "in 40 min" within a day, otherwise "Dec 1, 17:42", with
 * the year only when it isn't this one. `formatFull` gives the tooltip.
 */
export function formatWhen(iso: string, now: number) {
    const date = new Date(iso);
    const delta = now - date.getTime();
    if (Math.abs(delta) < DAY_MS) return delta >= 0 ? `${relative(delta)} ago` : `in ${relative(delta)}`;
    return (sameYear(date, now) ? monthDayTime : monthDayYearTime).format(date);
}

/** A date without a time, such as a release's: "Dec 1", or "Dec 1, 2025" in another year. */
export function formatDay(iso: string, now: number) {
    const date = new Date(iso);
    return (sameYear(date, now) ? monthDay : monthDayYear).format(date);
}

/** The full local timestamp, for a `title`. */
export function formatFull(iso: string) {
    return full.format(new Date(iso));
}

/** `formatWhen` with seconds, for telling apart snapshots taken in the same minute. */
export function formatWhenPrecise(iso: string, now: number) {
    const date = new Date(iso);
    if (Math.abs(now - date.getTime()) < DAY_MS) return timeSeconds.format(date);
    return `${(sameYear(date, now) ? monthDay : monthDayYear).format(date)}, ${timeSeconds.format(date)}`;
}

export function formatDuration(fromIso: string, toIso: string) {
    const seconds = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000));
    if (seconds < 60) return `${seconds} s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function shortOid(oid: string) {
    return oid.slice(0, 7);
}

/** `refs/heads/main` as `main`, `refs/tags/v1` as `v1`. */
export function refName(ref: string) {
    return ref.replace(/^refs\/(heads|tags)\//, "");
}

export function refKind(ref: string): "branch" | "tag" | "other" {
    if (ref.startsWith("refs/heads/")) return "branch";
    if (ref.startsWith("refs/tags/")) return "tag";
    return "other";
}

const naturalCompare = new Intl.Collator("en", { numeric: true, sensitivity: "base" }).compare;

/** The default branch, other branches by name, then tags newest version first (v0.18 > v0.10 > v0.9). */
export function compareRefs(a: string, b: string, defaultBranch: string | null) {
    const rank = (ref: string) => (ref === defaultBranch ? 0 : refKind(ref) === "branch" ? 1 : refKind(ref) === "tag" ? 2 : 3);
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    if (refKind(a) === "tag") return naturalCompare(refName(b), refName(a));
    return naturalCompare(refName(a), refName(b));
}

/** How much compression saved, such as `−38%`, or null when the file is stored as is. */
export function formatSaving(size: number, storedSize: number, compressed: boolean) {
    if (!compressed || size === 0) return null;
    return `−${Math.round((1 - storedSize / size) * 100)}%`;
}

export function baseName(path: string) {
    return path.split("/").pop() ?? path;
}
