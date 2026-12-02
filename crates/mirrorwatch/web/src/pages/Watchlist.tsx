import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api/client";
import type { ItemSummary, Kind, Watchlist, WatchlistEntry } from "../api/types";
import { IconCheck, IconPencil, IconPlus, IconTrash, IconX } from "../components/icons";
import { Page } from "../components/Shell";
import { ConfirmDialog, Empty, ErrorState, KindIcon, Pill, Segmented, SkeletonList, Spinner, Switch } from "../components/ui";
import { refreshOverview, useOverview } from "../lib/overviewStore";
import { Link, navigate, useLocation } from "../lib/router";
import { itemHref, itemStatus, KIND_LABEL, parseItemKey } from "../lib/status";
import { toast } from "../lib/toast";
import { useAction, useApi } from "../lib/useApi";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const URL_PATTERN = /^(?:https?:\/\/)?(?:www\.)?(github\.com|huggingface\.co)\/([^/?#]*)\/?([^/?#]*)/i;

function entryKey(entry: { kind: Kind; name: string }) {
    return `${entry.kind}:${entry.name.toLowerCase()}`;
}

/** `owner/name` and, for a pasted URL, the kind its site implies. */
function parseInput(input: string): { name: string; kind: Kind | null } {
    const text = input.trim();
    const url = URL_PATTERN.exec(text);
    if (!url) return { name: text.replace(/\/+$/, ""), kind: null };
    // A clone URL ends in `.git`, and a page URL can go on past the name, as `/tree/main` does.
    const kind: Kind = url[1]?.toLowerCase() === "github.com" ? "github" : "huggingface";
    return { name: `${url[2]}/${(url[3] ?? "").replace(/\.git$/i, "")}`, kind };
}

/** Keeps an element clear of the phone's bottom bar when it opens, such as an inline edit. */
function revealAboveBottomBar(element: HTMLElement | null) {
    element?.scrollIntoView({ block: "center", behavior: "smooth" });
}

export function WatchlistPage() {
    const read = useApi<Watchlist>(api.watchlist);
    const [highlight, setHighlight] = useState<string | null>(null);
    const changed = () => {
        read.reload();
        void refreshOverview();
    };
    return (
        <Page title="Watchlist" updatedAt={read.updatedAt} refreshing={read.loading} onRefresh={read.reload}>
            <h1 className="page-title" tabIndex={-1}>
                Watchlist {read.data ? <span className="count">{read.data.entries.length}</span> : null}
            </h1>
            <AddRow
                entries={read.data?.entries ?? []}
                onAdded={(key) => {
                    setHighlight(key);
                    changed();
                }}
            />
            {read.error && !read.data ? (
                <ErrorState message={read.error} status={read.errorStatus} onRetry={read.reload} />
            ) : read.data ? (
                <Entries entries={read.data.entries} highlight={highlight} onChanged={changed} />
            ) : (
                <div className="list">
                    <SkeletonList rows={6} />
                </div>
            )}
        </Page>
    );
}

/** One input. Note, the releases switch and the kind for a bare owner/name show once there is text. */
function AddRow({ entries, onAdded }: { entries: WatchlistEntry[]; onAdded: (key: string) => void }) {
    const { params } = useLocation();
    const preset = parseItemKey(params.get("add"));
    // The kind for a bare owner/name. A pasted URL decides its own kind without changing this.
    const [kind, setKind] = useState<Kind>(preset?.kind ?? "github");
    const [input, setInput] = useState(preset?.name ?? "");
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(true);
    const [attempted, setAttempted] = useState(false);
    const action = useAction();
    const field = useRef<HTMLInputElement>(null);
    const parsed = parseInput(input);
    const effectiveKind = parsed.kind ?? kind;
    const fromUrl = parsed.kind !== null;
    const valid = NAME_PATTERN.test(parsed.name);
    const duplicate = valid && entries.some((entry) => entryKey(entry) === entryKey({ kind: effectiveKind, name: parsed.name }));
    const problem = !input.trim()
        ? "Enter owner/name or a URL"
        : !valid
          ? "Use owner/name, or paste a GitHub or Hugging Face URL"
          : duplicate
            ? `${parsed.name} is already on the watchlist`
            : null;
    const noun = effectiveKind === "github" ? "repository" : "model";
    const open = input.trim() !== "";

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        setAttempted(true);
        if (problem) {
            field.current?.focus();
            return;
        }
        const entry: WatchlistEntry = {
            kind: effectiveKind,
            name: parsed.name,
            note: note.trim() || null,
            releases: effectiveKind === "github" && releases,
        };
        if (await action.run(() => api.addEntry(entry))) {
            setInput("");
            setNote("");
            setKind("github");
            setReleases(true);
            setAttempted(false);
            if (params.get("add")) navigate("/watchlist", { replace: true });
            toast("added · first copy runs now", { tone: "ok", subject: { label: entry.name, href: itemHref(entry.kind, entry.name) } });
            onAdded(entryKey(entry));
            field.current?.focus();
        }
    };
    const shownProblem = (attempted || duplicate) && input.trim() ? problem : attempted ? problem : null;
    return (
        <form className={open ? "card add-row open" : "card add-row"} onSubmit={(event) => void submit(event)} noValidate>
            <div className="add-main">
                <IconPlus size={16} className="icon faint" />
                <input
                    ref={field}
                    className={shownProblem ? "add-input invalid" : "add-input"}
                    value={input}
                    onChange={(event) => {
                        setInput(event.target.value);
                        setAttempted(false);
                        action.clearError();
                    }}
                    placeholder="owner/name or URL"
                    aria-label="Repository or model to add"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    aria-invalid={shownProblem ? true : undefined}
                    aria-describedby="add-problem"
                />
                {open ? (
                    <button type="submit" className="btn primary add-button" disabled={action.busy}>
                        {action.busy ? <Spinner /> : null}
                        Add {noun}
                    </button>
                ) : null}
            </div>
            {open ? (
                <div className="add-options">
                    {fromUrl ? (
                        <span className="add-kind-note">
                            <KindIcon kind={effectiveKind} size={14} />
                            {KIND_LABEL[effectiveKind]}
                        </span>
                    ) : (
                        <Segmented
                            label="Kind"
                            value={kind}
                            options={[
                                { value: "github", label: "GitHub" },
                                { value: "huggingface", label: "Hugging Face" },
                            ]}
                            onChange={setKind}
                        />
                    )}
                    <input className="input add-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note (optional)" aria-label="Note" />
                    {effectiveKind === "github" ? <Switch checked={releases} onChange={setReleases} label="Keep releases" /> : null}
                </div>
            ) : null}
            <p id="add-problem" className="form-error" aria-live="polite">
                {shownProblem ?? action.error ?? ""}
            </p>
        </form>
    );
}

function Entries({ entries, highlight, onChanged }: { entries: WatchlistEntry[]; highlight: string | null; onChanged: () => void }) {
    const [removing, setRemoving] = useState<WatchlistEntry | null>(null);
    const [focusKey, setFocusKey] = useState<string | null>(null);
    const listRef = useRef<HTMLUListElement>(null);
    const remove = useAction();
    const overview = useOverview();
    const summaries = new Map(overview.data?.items.map((item) => [entryKey(item), item]) ?? []);
    const rank = (entry: WatchlistEntry) => {
        const summary = summaries.get(entryKey(entry));
        return summary ? itemStatus(summary).rank : 4;
    };
    // The overview's order: what needs attention first, then by name.
    const sorted = [...entries].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

    useEffect(() => {
        if (!focusKey) return;
        const target = listRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusKey)}"] .entry-name`);
        if (target) {
            target.focus();
            setFocusKey(null);
        }
    }, [focusKey, entries]);

    useEffect(() => {
        if (!highlight) return;
        listRef.current?.querySelector(`[data-key="${CSS.escape(highlight)}"]`)?.scrollIntoView({ block: "nearest" });
    }, [highlight, entries]);

    if (entries.length === 0) return <Empty>Nothing watched yet</Empty>;
    const confirmRemove = async () => {
        if (!removing) return;
        const target = removing;
        const index = sorted.findIndex((entry) => entryKey(entry) === entryKey(target));
        const next = sorted[index + 1] ?? sorted[index - 1] ?? null;
        if (await remove.run(() => api.removeEntry(target.kind, target.name))) {
            setRemoving(null);
            setFocusKey(next ? entryKey(next) : null);
            toast("no longer watched · copies stay", {
                tone: "neutral",
                subject: { label: target.name, href: itemHref(target.kind, target.name) },
                action: {
                    label: "Undo",
                    run: () =>
                        void api.addEntry(target).then(
                            () => {
                                toast("watched again", { tone: "ok", subject: { label: target.name, href: itemHref(target.kind, target.name) } });
                                onChanged();
                            },
                            (error: unknown) => toast(`Couldn't watch it again: ${error instanceof Error ? error.message : String(error)}`, { tone: "danger" }),
                        ),
                },
            });
            onChanged();
        }
    };
    return (
        <>
            <ul className="list entry-list" ref={listRef} aria-label="Watched items">
                <li className="entry-head" aria-hidden="true">
                    <span>Item</span>
                    <span>Status</span>
                    <span>Releases</span>
                    <span />
                </li>
                {sorted.map((entry) => (
                    <EntryRow
                        key={entryKey(entry)}
                        entry={entry}
                        summary={summaries.get(entryKey(entry)) ?? null}
                        highlighted={highlight === entryKey(entry)}
                        onChanged={onChanged}
                        onRemove={() => {
                            remove.clearError();
                            setRemoving(entry);
                        }}
                    />
                ))}
            </ul>
            <ConfirmDialog
                open={removing !== null}
                title={removing ? `Stop watching ${removing.name}?` : ""}
                body="Its copies stay."
                confirmLabel="Stop watching"
                busy={remove.busy}
                error={remove.error}
                onConfirm={() => void confirmRemove()}
                onClose={() => setRemoving(null)}
            />
        </>
    );
}

/** A watched item. Edit turns the note and the releases cell into fields in place; the columns stay. */
function EntryRow({
    entry,
    summary,
    highlighted,
    onChanged,
    onRemove,
}: {
    entry: WatchlistEntry;
    summary: ItemSummary | null;
    highlighted: boolean;
    onChanged: () => void;
    onRemove: () => void;
}) {
    const status = summary ? itemStatus(summary) : null;
    const [editing, setEditing] = useState(false);
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(false);
    const action = useAction();
    const editButton = useRef<HTMLButtonElement>(null);
    const row = useRef<HTMLLIElement>(null);
    const github = entry.kind === "github";
    const formId = `edit-${entryKey(entry).replace(/[^a-z0-9-]/gi, "-")}`;
    const edit = () => {
        setNote(entry.note ?? "");
        setReleases(entry.releases);
        action.clearError();
        setEditing(true);
        window.setTimeout(() => revealAboveBottomBar(row.current), 50);
    };
    const cancel = () => {
        setEditing(false);
        window.setTimeout(() => editButton.current?.focus());
    };
    const save = async (event: FormEvent) => {
        event.preventDefault();
        const change = { note: note.trim() || null, releases: github && releases };
        if (change.note === entry.note && change.releases === entry.releases) {
            cancel();
            return;
        }
        if (await action.run(() => api.editEntry(entry.kind, entry.name, change))) {
            setEditing(false);
            toast("saved", { tone: "ok", subject: { label: entry.name, href: itemHref(entry.kind, entry.name) } });
            onChanged();
        }
    };
    const className = ["entry", highlighted ? "highlight" : "", editing ? "editing" : ""].filter(Boolean).join(" ");
    return (
        <li className={className} data-key={entryKey(entry)} ref={row}>
            <KindIcon kind={entry.kind} />
            <div className="entry-main">
                <Link className="entry-name" href={itemHref(entry.kind, entry.name)} data-row>
                    {entry.name}
                </Link>
                {editing ? (
                    <form id={formId} className="entry-edit" onSubmit={(event) => void save(event)}>
                        <input
                            className="input sm"
                            value={note}
                            placeholder="Note"
                            onChange={(event) => setNote(event.target.value)}
                            aria-label={`Note for ${entry.name}`}
                            autoFocus
                            onKeyDown={(event) => {
                                if (event.key === "Escape") {
                                    event.preventDefault();
                                    cancel();
                                }
                            }}
                        />
                        {action.error ? <span className="form-error">{action.error}</span> : null}
                    </form>
                ) : entry.note ? (
                    <span className="entry-note">{entry.note}</span>
                ) : null}
            </div>
            <span className="entry-status">{status ? <Pill tone={status.tone}>{status.label}</Pill> : null}</span>
            <span className="entry-releases" title={github ? undefined : "Models have no releases"}>
                {github ? (
                    editing ? (
                        <Switch checked={releases} onChange={setReleases} label={releases ? "kept" : "off"} form={formId} />
                    ) : entry.releases ? (
                        "kept"
                    ) : (
                        <span className="faint">not kept</span>
                    )
                ) : (
                    <span className="faint">—</span>
                )}
            </span>
            <span className="entry-actions">
                {/* Keyed apart: reusing the Edit button as Save would submit the form from the click on Edit. */}
                {editing ? (
                    <Fragment key="editing">
                        <button type="submit" form={formId} className="btn icon sm primary" disabled={action.busy} aria-label={`Save ${entry.name}`} title="Save">
                            {action.busy ? <Spinner size={12} /> : <IconCheck size={14} />}
                        </button>
                        <button type="button" className="btn icon sm ghost" onClick={cancel} aria-label="Cancel" title="Cancel">
                            <IconX size={14} />
                        </button>
                    </Fragment>
                ) : (
                    <Fragment key="idle">
                        <button ref={editButton} type="button" className="btn icon sm ghost" onClick={edit} aria-label={`Edit ${entry.name}`} title="Edit note and releases">
                            <IconPencil size={14} />
                        </button>
                        <button type="button" className="btn icon sm ghost" onClick={onRemove} aria-label={`Stop watching ${entry.name}`} title="Stop watching">
                            <IconTrash size={14} />
                        </button>
                    </Fragment>
                )}
            </span>
        </li>
    );
}
