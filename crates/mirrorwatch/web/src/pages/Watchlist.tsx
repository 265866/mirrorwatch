import { Badge, Button, DataTable, EmptyState, IconButton, IconPencil, IconPlus, IconTrash, Page, Section, SegmentedControl, Spinner, Switch, type TableColumn, type TableRowState, TextField } from "pergola";
import { useEffect, useRef, useState } from "react";
import { api, get, lookupUrl } from "../api/client";
import type { ItemSummary, Kind, Lookup, Watchlist, WatchlistEntry } from "../api/types";
import { ItemStatus, KindIcon, ToneLabel } from "../components/status";
import { refreshOverview, useOverview } from "../lib/overviewStore";
import { Link, navigate, useLocation } from "../lib/router";
import { itemHref, KIND_LABEL, parseItemKey } from "../lib/status";
import { toastItem } from "../lib/toast";
import { type Read, retryOf, useAction, useApi } from "../lib/useApi";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const URL_PATTERN = /^(?:https?:\/\/)?(?:www\.)?(github\.com|huggingface\.co)\/([^/?#]*)\/?([^/?#]*)/i;
const LOOKUP_DELAY_MS = 400;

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

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function WatchlistPage() {
    const read = useApi<Watchlist>(api.watchlist);
    // The row just added, or the one the typed name already has.
    const [marked, setMarked] = useState<string | null>(null);
    const changed = () => {
        read.reload();
        void refreshOverview();
    };
    const entries = read.data?.entries ?? [];
    return (
        <Page title="Watchlist" count={read.data?.entries.length} updatedAt={read.updatedAt} refreshError={read.error} refreshing={read.loading} onRefresh={read.reload}>
            <AddRow
                entries={entries}
                onMatch={setMarked}
                onAdded={changed}
            />
            <Entries read={read} marked={marked} onChanged={changed} />
        </Page>
    );
}

type LookupState = { name: string; result: Lookup | null; loading: boolean };

/** Asks the service where a bare `owner/name` exists, once typing pauses. */
function useLookup(name: string | null): LookupState | null {
    const [state, setState] = useState<LookupState | null>(null);
    useEffect(() => {
        if (!name) {
            setState(null);
            return;
        }
        setState({ name, result: null, loading: true });
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            get<Lookup>(lookupUrl(name), controller.signal).then(
                (result) => setState({ name, result, loading: false }),
                () => {
                    if (!controller.signal.aborted) setState({ name, result: null, loading: false });
                },
            );
        }, LOOKUP_DELAY_MS);
        return () => {
            window.clearTimeout(timer);
            controller.abort();
        };
    }, [name]);
    return state?.name === name ? state : null;
}

type Verdict = { kind: Kind | null; text: string; tone: "ok" | "warning" | "neutral"; missing: boolean };

/** Where the name was found: the kind to preselect, a line to show, and whether it exists at all. */
function lookupVerdict(result: Lookup | null, urlKind: Kind | null): Verdict | null {
    if (!result) return null;
    if (urlKind) {
        const presence = result[urlKind];
        if (presence === "found") return { kind: urlKind, text: `Found on ${KIND_LABEL[urlKind]}`, tone: "ok", missing: false };
        if (presence === "missing") return { kind: urlKind, text: `Not found on ${KIND_LABEL[urlKind]}`, tone: "warning", missing: true };
        return null;
    }
    const github = result.github === "found";
    const hf = result.huggingface === "found";
    if (github && hf) return { kind: null, text: "On both GitHub and Hugging Face: pick one", tone: "neutral", missing: false };
    if (github) return { kind: "github", text: "Found on GitHub", tone: "ok", missing: false };
    if (hf) return { kind: "huggingface", text: "Found on Hugging Face", tone: "ok", missing: false };
    if (result.github === "missing" && result.huggingface === "missing") return { kind: null, text: "Not found on GitHub or Hugging Face", tone: "warning", missing: true };
    return null;
}

/**
 * One input. The kind comes from a pasted URL, else from where the name exists, preselected in one
 * kind control that can still be changed. While the lookup runs the button waits; Enter pressed
 * meanwhile adds once the lookup answers, with the kind it found. A name found nowhere takes a
 * second click; a name already watched collapses to one line that links to its item.
 */
function AddRow({ entries, onMatch, onAdded }: { entries: readonly WatchlistEntry[]; onMatch: (key: string) => void; onAdded: () => void }) {
    const { params } = useLocation();
    const preset = parseItemKey(params.get("add"));
    const [chosenKind, setChosenKind] = useState<Kind | null>(preset?.kind ?? null);
    const [input, setInput] = useState(preset?.name ?? "");
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(true);
    const [attempted, setAttempted] = useState(false);
    const [armed, setArmed] = useState(false);
    const [queued, setQueued] = useState(false);
    const action = useAction();
    const field = useRef<HTMLInputElement>(null);
    const parsed = parseInput(input);
    const valid = NAME_PATTERN.test(parsed.name);
    const lookup = useLookup(valid ? parsed.name : null);
    const looking = valid && (lookup === null || lookup.loading);
    const verdict = lookupVerdict(lookup?.result ?? null, parsed.kind);
    // A URL decides; then the user's own pick; then where the name was found; GitHub otherwise.
    const kind: Kind = parsed.kind ?? chosenKind ?? verdict?.kind ?? "github";
    const existing = valid ? entries.find((entry) => entryKey(entry) === entryKey({ kind, name: parsed.name })) : undefined;
    const problem = !input.trim() ? "Enter owner/name or a URL" : !valid ? "Use owner/name, or paste a GitHub or Hugging Face URL" : null;
    const open = input.trim() !== "";
    const missing = verdict?.missing === true;
    const label = !valid ? "Add" : missing ? (armed ? `Add ${parsed.name} anyway` : "Add anyway") : `Add ${parsed.name}`;

    const add = async () => {
        const entry: WatchlistEntry = { kind, name: parsed.name, note: note.trim() || null, releases: kind === "github" && releases };
        if (await action.run(() => api.addEntry(entry))) {
            setInput("");
            setNote("");
            setChosenKind(null);
            setReleases(true);
            setAttempted(false);
            setArmed(false);
            if (params.get("add")) navigate("/watchlist", { replace: true });
            toastItem({ label: entry.name, href: itemHref(entry.kind, entry.name) }, "Added · first copy runs now", "ok");
            onMatch(entryKey(entry));
            onAdded();
            field.current?.focus();
        }
    };
    // What one press of Enter or Add does, now that the lookup has answered.
    const settle = () => {
        if (existing) {
            navigate(itemHref(existing.kind, existing.name));
            return;
        }
        if (missing && !armed) {
            setArmed(true);
            return;
        }
        void add();
    };
    const submit = (event: { preventDefault: () => void }) => {
        event.preventDefault();
        setAttempted(true);
        if (problem) {
            field.current?.focus();
            return;
        }
        if (looking) {
            setQueued(true);
            return;
        }
        settle();
    };
    useEffect(() => {
        if (!queued || looking) return;
        setQueued(false);
        settle();
    }, [queued, looking]);
    const match = existing && entryKey(existing);
    useEffect(() => {
        if (match) onMatch(match);
    }, [match, onMatch]);

    // One status line: an error, the lookup running, or what it found.
    const error = (attempted ? problem : null) ?? action.error;
    return (
        <form className="add-row" onSubmit={submit} noValidate>
            <div className="add-main">
                <TextField
                    ref={field}
                    value={input}
                    prefix={<IconPlus size={14} />}
                    // Enter is handled here: the browser's own submit does nothing without a button (already watched).
                    onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing) submit(event);
                    }}
                    onValueChange={(value) => {
                        setInput(value);
                        setChosenKind(null);
                        setAttempted(false);
                        setArmed(false);
                        setQueued(false);
                        action.clearError();
                    }}
                    placeholder="owner/name or URL"
                    aria-label="Repository or model to add"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    invalid={error !== null}
                    aria-describedby="add-lookup"
                />
                {open && !existing ? (
                    <Button type="submit" variant={missing || looking || !valid ? "secondary" : "primary"} busy={action.busy} disabled={looking}>
                        {label}
                    </Button>
                ) : null}
            </div>
            <div className="add-status" id="add-lookup" aria-live="polite">
                {existing ? (
                    <span>
                        <strong>{existing.name}</strong> is already watched ·{" "}
                        <Link className="link" href={itemHref(existing.kind, existing.name)}>
                            Open →
                        </Link>
                    </span>
                ) : error ? (
                    <span className="danger">{error}</span>
                ) : !valid ? null : looking ? (
                    <>
                        <Spinner size={12} /> Looking it up…
                    </>
                ) : verdict ? (
                    <ToneLabel tone={verdict.tone}>{verdict.text}</ToneLabel>
                ) : null}
                {/* A pasted URL shows the name it resolves to. */}
                {parsed.kind && valid && !existing ? <Badge mono title={`Adds ${KIND_LABEL[parsed.kind]} ${parsed.name}`}>{parsed.name}</Badge> : null}
            </div>
            {open && !existing ? (
                <div className="add-options">
                    <SegmentedControl
                        label="Kind"
                        size="sm"
                        value={kind}
                        options={[
                            { value: "github", label: "GitHub" },
                            { value: "huggingface", label: "Hugging Face" },
                        ]}
                        onChange={(next) => {
                            setChosenKind(next);
                            setArmed(false);
                        }}
                    />
                    <TextField size="sm" value={note} onValueChange={setNote} placeholder="Note (optional)" aria-label="Note" />
                    {kind === "github" ? <Switch size="sm" checked={releases} onChange={setReleases} label="Keep releases" /> : null}
                </div>
            ) : null}
        </form>
    );
}

interface Row {
    entry: WatchlistEntry;
    summary: ItemSummary | null;
    onEdit: () => void;
    onRemove: () => void;
    onChanged: () => void;
}

const rowKey = ({ entry }: Row) => entryKey(entry);

const COLUMNS: TableColumn<Row>[] = [
    {
        id: "item",
        header: "Item",
        width: "2fr",
        cell: ({ entry }) => (
            <>
                <KindIcon kind={entry.kind} size={14} /> {entry.name}
            </>
        ),
        card: { line: 1 },
    },
    { id: "status", header: "Status", width: "112px", priority: 2, cell: ({ summary }) => (summary ? <ItemStatus item={summary} /> : null), card: { line: 1, side: "end" } },
    {
        id: "note",
        header: "Note",
        width: "2.4fr",
        // The note itself is what you press to edit it.
        cell: ({ entry, onEdit }) => (
            <button type="button" className="note-button" data-note={entryKey(entry)} onClick={onEdit} aria-label={`Edit the note for ${entry.name}`} title="Edit the note">
                {entry.note ?? <IconPencil size={13} />}
            </button>
        ),
        card: { line: 2, side: "full" },
    },
    { id: "releases", header: "Releases", width: "120px", cell: ({ entry, onChanged }) => (entry.kind === "github" ? <ReleasesSwitch entry={entry} onChanged={onChanged} /> : <span title="Models have no releases">–</span>), card: { line: 3, label: true } },
    {
        id: "actions",
        header: <span className="pg-sr-only">Actions</span>,
        name: "Actions",
        kind: "actions",
        width: "44px",
        cell: ({ entry, onRemove }) => <IconButton size="sm" label={`Stop watching ${entry.name}`} title="Stop watching; the copies stay" icon={<IconTrash size={14} />} onClick={onRemove} />,
        card: { line: 3, side: "end" },
    },
];

/** Finds what to focus once the table has drawn the row again. */
function focusNote(key: string) {
    window.setTimeout(() => document.querySelector<HTMLElement>(`[data-note="${CSS.escape(key)}"]`)?.focus());
}

/** The watchlist as a table. A removed row stays, with Undo, until the page is left. */
function Entries({ read, marked, onChanged }: { read: Read<Watchlist>; marked: string | null; onChanged: () => void }) {
    const entries = read.data?.entries ?? [];
    const overview = useOverview();
    const summaries = new Map(overview.data?.items.map((item) => [entryKey(item), item]) ?? []);
    const [removed, setRemoved] = useState<Map<string, WatchlistEntry>>(new Map());
    const [editing, setEditing] = useState<string | null>(null);
    const live = new Set(entries.map(entryKey));
    const shown = [...entries, ...[...removed.values()].filter((entry) => !live.has(entryKey(entry)))].sort((a, b) => a.name.localeCompare(b.name));

    useEffect(() => {
        if (marked) document.querySelector(`[data-note="${CSS.escape(marked)}"]`)?.scrollIntoView({ block: "nearest" });
    }, [marked, entries.length]);

    const remove = async (target: WatchlistEntry) => {
        try {
            await api.removeEntry(target.kind, target.name);
        } catch (error) {
            toastItem({ label: target.name }, `Couldn't stop watching: ${errorText(error)}`, "danger");
            return;
        }
        setRemoved((previous) => new Map(previous).set(entryKey(target), target));
        onChanged();
    };
    // Undo puts the entry back exactly as it was: its note and its releases setting.
    const undo = async (target: WatchlistEntry) => {
        try {
            await api.addEntry({ kind: target.kind, name: target.name, note: target.note, releases: target.releases });
        } catch (error) {
            toastItem({ label: target.name }, `Couldn't watch it again: ${errorText(error)}`, "danger");
            return;
        }
        setRemoved((previous) => {
            const next = new Map(previous);
            next.delete(entryKey(target));
            return next;
        });
        onChanged();
    };
    const rowState = ({ entry }: Row): TableRowState => {
        const key = entryKey(entry);
        if (removed.has(key) && !live.has(key)) return { removed: { text: <RemovedText name={entry.name} />, onUndo: () => void undo(entry) } };
        if (editing === key) {
            return {
                editor: (
                    <NoteEditor
                        entry={entry}
                        onDone={(changed) => {
                            setEditing(null);
                            focusNote(key);
                            if (changed) onChanged();
                        }}
                    />
                ),
            };
        }
        return { href: itemHref(entry.kind, entry.name), fresh: marked === key };
    };
    return (
        <Section aria-label="Watched items">
            <DataTable
                label="Watched items"
                columns={COLUMNS}
                rows={shown.map((entry) => ({ entry, summary: summaries.get(entryKey(entry)) ?? null, onEdit: () => setEditing(entryKey(entry)), onRemove: () => void remove(entry), onChanged }))}
                rowKey={rowKey}
                rowState={rowState}
                loading={read.loading && !read.data}
                loadingRows={6}
                error={read.error}
                onRetry={retryOf(read)}
                empty={<EmptyState look="line" title="Nothing watched yet" />}
            />
        </Section>
    );
}

function RemovedText({ name }: { name: string }) {
    return (
        <span role="status">
            <s>{name}</s> Removed · copies stay
        </span>
    );
}

/** A row's note while it is edited: Enter or leaving the field saves it, Escape drops the change. */
function NoteEditor({ entry, onDone }: { entry: WatchlistEntry; onDone: (changed: boolean) => void }) {
    const [note, setNote] = useState(entry.note ?? "");
    const action = useAction();
    const over = useRef(false);
    const save = async () => {
        if (over.current) return;
        const next = note.trim() || null;
        const changed = next !== entry.note;
        if (changed && !(await action.run(() => api.editEntry(entry.kind, entry.name, { note: next, releases: entry.releases })))) return;
        over.current = true;
        onDone(changed);
    };
    return (
        <div className="note-editor">
            <span>
                <KindIcon kind={entry.kind} size={14} /> {entry.name}
            </span>
            <TextField
                autoFocus
                size="sm"
                value={note}
                onValueChange={setNote}
                placeholder="Note"
                aria-label={`Note for ${entry.name}`}
                invalid={action.error !== null}
                onBlur={() => void save()}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) void save();
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    over.current = true;
                    onDone(false);
                }}
            />
            {action.error ? (
                <span className="danger" role="alert">
                    {action.error}
                </span>
            ) : null}
        </div>
    );
}

/** Saves at once. It shows the new value meanwhile, and goes back if saving fails. */
function ReleasesSwitch({ entry, onChanged }: { entry: WatchlistEntry; onChanged: () => void }) {
    const [wanted, setWanted] = useState<boolean | null>(null);
    const [saved, setSaved] = useState(false);
    const action = useAction();
    useEffect(() => setWanted(null), [entry.releases]);
    useEffect(() => {
        if (!saved) return;
        const timer = window.setTimeout(() => setSaved(false), 1800);
        return () => window.clearTimeout(timer);
    }, [saved]);
    const change = async (releases: boolean) => {
        setWanted(releases);
        setSaved(false);
        if (await action.run(() => api.editEntry(entry.kind, entry.name, { note: entry.note, releases }))) {
            setSaved(true);
            onChanged();
        } else {
            setWanted(null);
            toastItem({ label: entry.name }, "Couldn't change releases", "danger");
        }
    };
    return (
        <span className="releases-switch">
            <Switch size="sm" hideLabel label={`Keep releases for ${entry.name}`} checked={wanted ?? entry.releases} busy={action.busy} onChange={(value) => void change(value)} />
            <span className="ok" role="status">
                {saved ? "Saved" : ""}
            </span>
        </span>
    );
}
