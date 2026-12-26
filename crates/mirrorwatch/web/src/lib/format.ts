import { formatBytes } from "pergola";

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

/** How a file is kept: "14 kB, zstd −38%", or "as is". */
export function storedAs({ size, stored_size, compressed }: { size: number; stored_size: number; compressed: boolean }) {
    if (!compressed || size === 0) return `${formatBytes(stored_size)}, as is`;
    return `${formatBytes(stored_size)}, zstd −${Math.min(99, Math.round((1 - stored_size / size) * 100))}%`;
}

export function baseName(path: string) {
    return path.split("/").pop() ?? path;
}
