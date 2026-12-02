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

export function formatAgo(iso: string | null, now: number) {
    if (!iso) return "never";
    const seconds = Math.round((now - Date.parse(iso)) / 1000);
    const future = seconds < 0;
    const abs = Math.abs(seconds);
    let text: string;
    if (abs < 45) text = `${abs} s`;
    else if (abs < 60 * 60) text = `${Math.round(abs / 60)} min`;
    else if (abs < 60 * 60 * 36) text = `${Math.round(abs / 3600)} h`;
    else if (abs < 60 * 60 * 24 * 60) text = `${Math.round(abs / 86400)} d`;
    else return formatDate(iso);
    return future ? `in ${text}` : `${text} ago`;
}

const dateTime = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
});
const dateOnly = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" });

export function formatDateTime(iso: string) {
    return dateTime.format(new Date(iso));
}

export function formatDate(iso: string) {
    return dateOnly.format(new Date(iso));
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

/** How much compression saved, such as `-38%`, or null when the file is stored as is. */
export function formatSaving(size: number, storedSize: number, compressed: boolean) {
    if (!compressed || size === 0) return null;
    return `−${Math.round((1 - storedSize / size) * 100)}%`;
}
