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
const clock = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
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

/** `formatWhen` plus the time of day to the second, only where two things would otherwise read the same. */
export function formatWhenWithClock(iso: string, now: number) {
    return `${formatWhen(iso, now)} · ${clock.format(new Date(iso))}`;
}

/** The full local timestamp, for a `title`. */
export function formatFull(iso: string) {
    return full.format(new Date(iso));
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

/** How much compression saved, such as "zstd −38%", or null when the file is stored as is. */
export function formatSaving(size: number, storedSize: number, compressed: boolean) {
    if (!compressed || size === 0) return null;
    return `stored ${formatBytes(storedSize)}, zstd −${Math.min(99, Math.round((1 - storedSize / size) * 100))}%`;
}

export function baseName(path: string) {
    return path.split("/").pop() ?? path;
}
