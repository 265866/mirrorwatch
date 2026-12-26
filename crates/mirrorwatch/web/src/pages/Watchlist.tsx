import { Badge, Button, DataTable, EmptyState, IconButton, IconPencil, IconPlus, IconTrash, Page, Section, SegmentedControl, Spinner, Switch, type TableColumn, type TableRowState, TextField } from "pergola";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, get } from "../api/client";
import type { ItemSummary, Kind, Lookup, Watchlist, WatchlistEntry } from "../api/types";
import { ItemStatus, KindIcon, ToneLabel } from "../components/status";
import { type Read, retryOf } from "../lib/data";
import { overview } from "../lib/overview";
import { historyKey, Link, navigate, useLocation } from "../lib/router";
import { useOnLeave } from "../lib/session";
import { itemHref, KIND_LABEL, parseItemKey } from "../lib/status";
import { toastItem } from "../lib/toast";
import { dropNote, editNote, entryKey, forgetFailure, forgetRemoved, keepReleases, type NoteDraft, saveNote, stopWatching, typeNote, useWatchlist, useWork, watch, type Work } from "../lib/watches";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const URL_PATTERN = /^(?:https?:\/\/)?(?:www\.)?(github\.com|huggingface\.co)\/([^/?#]*)\/?([^/?#]*)/i;
const LOOKUP_DELAY_MS = 400;

/** `owner/name` and, for a pasted URL, the kind its site implies. */
function parseInput(input: string): { name: string; kind: Kind | null } {
    const text = input.trim();
    const url = URL_PATTERN.exec(text);
    if (!url) return { name: text.replace(/\/+$/, ""), kind: null };
    // A clone URL ends in `.git`, and a page URL can go on past the name, as `/tree/main` does.
    const kind: Kind = url[1]?.toLowerCase() === "github.com" ? "github" : "huggingface";
    return { name: `${url[2]}/${(url[3] ?? "").replace(/\.git$/i, "")}`, kind };
}

export function WatchlistPage() {
    const read = useWatchlist();
    // The row the typed name already has, or else the one just added.
    const [matched, setMatched] = useState<string | null>(null);
    const [added, setAdded] = useState<string | null>(null);
    useOnLeave("/watchlist", forgetRemoved);
    return (
        <Page title="Watchlist" count={read.data?.entries.length} updatedAt={read.updatedAt} refreshError={read.error} refreshing={read.loading} onRefresh={read.reload}>
            <AddRow entries={read.data?.entries ?? []} onMatch={setMatched} onAdded={setAdded} />
            <Entries read={read} marked={matched ?? added} />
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
            get(api.lookup(name), controller.signal).then(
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
function AddRow({ entries, onMatch, onAdded }: { entries: readonly WatchlistEntry[]; onMatch: (key: string | null) => void; onAdded: (key: string) => void }) {
    const { params } = useLocation();
    const preset = parseItemKey(params.get("add"));
    const [chosenKind, setChosenKind] = useState<Kind | null>(preset?.kind ?? null);
    const [input, setInput] = useState(preset?.name ?? "");
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(true);
    const [attempted, setAttempted] = useState(false);
    const [armed, setArmed] = useState(false);
    const [queued, setQueued] = useState(false);
    const field = useRef<HTMLInputElement>(null);
    /** Counts the edits, so an answer can tell whether the form still holds what was sent. */
    const edits = useRef(0);
    const parsed = parseInput(input);
    const valid = NAME_PATTERN.test(parsed.name);
    const lookup = useLookup(valid ? parsed.name : null);
    const looking = valid && (lookup === null || lookup.loading);
    const verdict = lookupVerdict(lookup?.result ?? null, parsed.kind);
    // A URL decides; then the user's own pick; then where the name was found; GitHub otherwise.
    const kind: Kind = parsed.kind ?? chosenKind ?? verdict?.kind ?? "github";
    const existing = valid ? entries.find((entry) => entryKey(entry) === entryKey({ kind, name: parsed.name })) : undefined;
    const target = entryKey({ kind, name: parsed.name });
    const { moving, failed } = useWork().get(target) ?? {};
    const isAdding = moving === "adding";
    /** An add that is on its way keeps what was sent with it, so the next item starts without it. */
    const startNext = () => {
        edits.current += 1;
        if (!isAdding) return;
        setNote("");
        setReleases(true);
    };
    const problem = !input.trim() ? "Enter owner/name or a URL" : !valid ? "Use owner/name, or paste a GitHub or Hugging Face URL" : null;
    const open = input.trim() !== "";
    const missing = verdict?.missing === true;
    const label = !valid ? "Add" : missing ? (armed ? `Add ${parsed.name} anyway` : "Add anyway") : `Add ${parsed.name}`;

    // Which item's error the form would show, for an answer that comes later.
    const shown = useRef<string | null>(null);
    useLayoutEffect(() => {
        shown.current = valid ? target : null;
        return () => {
            shown.current = null;
        };
    }, [valid, target]);

    const add = async () => {
        const entry: WatchlistEntry = { kind, name: parsed.name, note: note.trim() || null, releases: kind === "github" && releases };
        const from = historyKey();
        const sent = edits.current;
        if (!(await watch(entry, () => entry, () => shown.current === target))) return;
        toastItem({ label: entry.name, href: itemHref(entry.kind, entry.name) }, "Added · first copy runs now", "ok");
        // The person may have gone on to the next entry or to another page, or come back to this one.
        if (edits.current !== sent || historyKey() !== from) return;
        if (params.get("add")) navigate("/watchlist", { replace: true });
        setInput("");
        setNote("");
        setChosenKind(null);
        setReleases(true);
        setAttempted(false);
        setArmed(false);
        onAdded(entryKey(entry));
        field.current?.focus();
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
    useEffect(() => onMatch(match ?? null), [match, onMatch]);

    // One status line: an error, the lookup running, or what it found.
    const error = (attempted ? problem : null) ?? (valid ? failed : null) ?? null;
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
                        startNext();
                        setInput(value);
                        setChosenKind(null);
                        setAttempted(false);
                        setArmed(false);
                        setQueued(false);
                        forgetFailure(target);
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
                    <Button type="submit" variant={missing || looking || !valid ? "secondary" : "primary"} busy={isAdding} disabled={looking}>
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
                            startNext();
                            setChosenKind(next);
                            setArmed(false);
                        }}
                    />
                    <TextField
                        size="sm"
                        value={note}
                        onValueChange={(text) => {
                            edits.current += 1;
                            setNote(text);
                        }}
                        disabled={isAdding}
                        placeholder="Note (optional)"
                        aria-label="Note"
                    />
                    {kind === "github" ? (
                        <Switch
                            size="sm"
                            checked={releases}
                            busy={isAdding}
                            onChange={(isKept) => {
                                edits.current += 1;
                                setReleases(isKept);
                            }}
                            label="Keep releases"
                        />
                    ) : null}
                </div>
            ) : null}
        </form>
    );
}

interface Row {
    entry: WatchlistEntry;
    summary: ItemSummary | null;
    work: Work;
}

const rowKey = ({ entry }: Row) => entryKey(entry);

const COLUMNS: TableColumn<Row>[] = [
    {
        id: "item",
        header: "Item",
        width: "2fr",
        cell: ({ entry }) => (
            <>
                <KindIcon kind={entry.kind} size={14} /> <span title={entry.name}>{entry.name}</span>
            </>
        ),
        card: { line: 1 },
    },
    { id: "status", header: "Status", width: "112px", cell: ({ summary }) => (summary ? <ItemStatus item={summary} /> : null), card: { line: 1, side: "end" } },
    {
        id: "note",
        header: "Note",
        width: "2.4fr",
        // The note itself is what you press to edit it.
        cell: ({ entry, work }) => (
            <button type="button" className="note-button" data-note={entryKey(entry)} disabled={work.moving !== undefined} onClick={() => editNote(entry)} aria-label={`Edit the note for ${entry.name}`} title="Edit the note">
                {entry.note ?? <IconPencil size={13} />}
            </button>
        ),
        card: { line: 2, side: "full" },
    },
    { id: "releases", header: "Releases", width: "120px", cell: ({ entry, work }) => (entry.kind === "github" ? <ReleasesSwitch entry={entry} work={work} /> : <span title="Models have no releases">–</span>), card: { line: 3, label: true } },
    {
        id: "actions",
        header: <span className="pg-sr-only">Actions</span>,
        name: "Actions",
        kind: "actions",
        width: "44px",
        cell: ({ entry, work }) => <IconButton size="sm" label={`Stop watching ${entry.name}`} title="Stop watching; the copies stay" icon={<IconTrash size={14} />} busy={work.moving === "removing"} onClick={() => stopWatching(entry)} />,
        card: { line: 3, side: "end" },
    },
];

/** The row's note, by which the row is found once the table has drawn it again. */
const noteButton = (key: string) => document.querySelector<HTMLElement>(`[data-note="${CSS.escape(key)}"]`);

const IDLE: Work = {};

/** The watchlist as a table. A removed row stays, with Undo, until the page is left. */
function Entries({ read, marked }: { read: Read<Watchlist>; marked: string | null }) {
    const work = useWork();
    const summaries = new Map(overview.use().data?.items.map((item) => [entryKey(item), item]) ?? []);
    const entries = read.data?.entries ?? [];
    const live = new Set(entries.map(entryKey));
    const removed = [...work.values()].flatMap((one) => (one.removed && !live.has(entryKey(one.removed)) ? [one.removed] : []));
    const rows = [...entries, ...removed]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((entry): Row => ({ entry, summary: summaries.get(entryKey(entry)) ?? null, work: work.get(entryKey(entry)) ?? IDLE }));

    useEffect(() => {
        if (marked) noteButton(marked)?.scrollIntoView({ block: "nearest" });
    }, [marked, entries.length]);

    // Undo puts the entry back exactly as it was, and gives the focus it had to the row.
    const undo = async (entry: WatchlistEntry) => {
        if (!(await watch(entry, () => entry))) return;
        setTimeout(() => {
            if (document.activeElement === document.body) noteButton(entryKey(entry))?.closest('[role="row"]')?.querySelector<HTMLElement>(".pg-table-link")?.focus();
        });
    };
    const rowState = ({ entry, work: { moving, note } }: Row): TableRowState => {
        const key = entryKey(entry);
        if (!live.has(key)) return { removed: { text: <RemovedText name={entry.name} />, onUndo: moving ? undefined : () => void undo(entry) } };
        if (note) return { editor: <NoteEditor entry={entry} draft={note} /> };
        return { href: itemHref(entry.kind, entry.name), fresh: marked === key };
    };
    return (
        <Section aria-label="Watched items">
            <DataTable
                label="Watched items"
                columns={COLUMNS}
                rows={rows}
                rowKey={rowKey}
                rowState={rowState}
                cardsBelow={720}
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
function NoteEditor({ entry, draft }: { entry: WatchlistEntry; draft: NoteDraft }) {
    const key = entryKey(entry);
    const field = useRef<HTMLInputElement>(null);
    // An editor that closes under the focus hands it to the note. One that closes later leaves it where it went.
    useLayoutEffect(() => {
        const input = field.current;
        return () => {
            if (input === document.activeElement) setTimeout(() => noteButton(key)?.focus());
        };
    }, [key]);
    return (
        <div className="note-editor">
            <span>
                <KindIcon kind={entry.kind} size={14} /> {entry.name}
            </span>
            <TextField
                ref={field}
                autoFocus={draft.sent === null && draft.error === null}
                size="sm"
                value={draft.text}
                onValueChange={(text) => typeNote(key, text)}
                placeholder="Note"
                aria-label={`Note for ${entry.name}`}
                invalid={draft.error !== null}
                onBlur={() => saveNote(entry)}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) saveNote(entry);
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    dropNote(key);
                }}
            />
            {draft.error ? (
                <span className="danger" role="alert">
                    {draft.error}
                </span>
            ) : null}
        </div>
    );
}

/** Saves at once. It shows the new value meanwhile, and goes back if saving fails. */
function ReleasesSwitch({ entry, work: { releases, saved, moving } }: { entry: WatchlistEntry; work: Work }) {
    return (
        <span className="releases-switch">
            <Switch size="sm" hideLabel label={`Keep releases for ${entry.name}`} checked={releases ?? entry.releases} busy={releases !== undefined || moving !== undefined} onChange={(value) => keepReleases(entry, value)} />
            <span className="ok" role="status">
                {saved ? "Saved" : ""}
            </span>
        </span>
    );
}
