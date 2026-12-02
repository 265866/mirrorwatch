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

const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const monthDayYear = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" });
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

function relative(ms: number) {
    const seconds = Math.round(Math.abs(ms) / 1000);
    if (seconds < 60) return `${seconds} s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
    return `${Math.round(seconds / 3600)} h`;
}

/**
 * The one time format: "5 h ago" or "in 40 min" within a day, otherwise "Feb 28", with the year
 * only when it isn't this one. `formatFull` gives the tooltip.
 */
export function formatWhen(iso: string, now: number) {
    const date = new Date(iso);
    const delta = now - date.getTime();
    if (Math.abs(delta) < DAY_MS) return delta >= 0 ? `${relative(delta)} ago` : `in ${relative(delta)}`;
    return (date.getFullYear() === new Date(now).getFullYear() ? monthDay : monthDayYear).format(date);
}

/** The full local timestamp, for a `title`. */
export function formatFull(iso: string) {
    return full.format(new Date(iso));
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

/** How much compression saved, such as "zstd −38%", or null when the file is stored as is. */
export function formatSaving(size: number, storedSize: number, compressed: boolean) {
    if (!compressed || size === 0) return null;
    return `stored ${formatBytes(storedSize)}, zstd −${Math.min(99, Math.round((1 - storedSize / size) * 100))}%`;
}

export function baseName(path: string) {
    return path.split("/").pop() ?? path;
}

const stamp = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const stampYear = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const seconds = new Intl.DateTimeFormat("en-US", { second: "2-digit" });

/** A point in time that names a version, such as a snapshot: "Dec 1, 17:42", with ":05" seconds when asked. */
export function formatStamp(iso: string, now: number, withSeconds = false) {
    const date = new Date(iso);
    const text = (date.getFullYear() === new Date(now).getFullYear() ? stamp : stampYear).format(date);
    return withSeconds ? `${text}:${seconds.format(date).padStart(2, "0")}` : text;
}

const clock = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** A day, as a list's group heading: "Feb 14", with the year when it isn't this one. */
export function formatDay(iso: string, now: number) {
    const date = new Date(iso);
    return (date.getFullYear() === new Date(now).getFullYear() ? monthDay : monthDayYear).format(date);
}

/** The time of day, under a day heading: "17:42". */
export function formatClock(iso: string) {
    return clock.format(new Date(iso));
}
