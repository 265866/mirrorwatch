import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { api, get, lookupUrl } from "../api/client";
import type { ItemSummary, Kind, Lookup, Watchlist, WatchlistEntry } from "../api/types";
import { IconCheck, IconChevronDown, IconPencil, IconPlus, IconTrash, IconX } from "../components/icons";
import { Page } from "../components/Shell";
import { Empty, ErrorState, KindIcon, Segmented, SkeletonList, Spinner, StatusIcon, Switch } from "../components/ui";
import { refreshOverview, useOverview } from "../lib/overviewStore";
import { Link, navigate, useLocation } from "../lib/router";
import { itemHref, itemStatus, KIND_LABEL, parseItemKey } from "../lib/status";
import { toast } from "../lib/toast";
import { useAction, useApi } from "../lib/useApi";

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
 * One input. The kind comes from a pasted URL, else from where the name exists; once known it shows
 * as a chip that can still be changed. A name found nowhere takes a second click to add.
 */
function AddRow({ entries, onAdded }: { entries: WatchlistEntry[]; onAdded: (key: string) => void }) {
    const { params } = useLocation();
    const preset = parseItemKey(params.get("add"));
    const [chosenKind, setChosenKind] = useState<Kind | null>(preset?.kind ?? null);
    const [choosing, setChoosing] = useState(false);
    const [input, setInput] = useState(preset?.name ?? "");
    const [note, setNote] = useState("");
    const [releases, setReleases] = useState(true);
    const [attempted, setAttempted] = useState(false);
    const [armed, setArmed] = useState(false);
    const action = useAction();
    const field = useRef<HTMLInputElement>(null);
    const parsed = parseInput(input);
    const valid = NAME_PATTERN.test(parsed.name);
    const lookup = useLookup(valid ? parsed.name : null);
    const verdict = lookupVerdict(lookup?.result ?? null, parsed.kind);
    // A URL decides; then the user's own pick; then where the name was found; GitHub otherwise.
    const kind: Kind = parsed.kind ?? chosenKind ?? verdict?.kind ?? "github";
    const detected = parsed.kind !== null || (verdict?.kind ?? null) !== null;
    const duplicate = valid && entries.some((entry) => entryKey(entry) === entryKey({ kind, name: parsed.name }));
    const problem = !input.trim() ? "Enter owner/name or a URL" : !valid ? "Use owner/name, or paste a GitHub or Hugging Face URL" : null;
    const open = input.trim() !== "";
    const missing = verdict?.missing === true;
    const noun = `${KIND_LABEL[kind]} ${kind === "github" ? "repository" : "model"}`;
    const label = duplicate ? "Already watched" : missing ? (armed ? `Add ${parsed.name} anyway` : "Add anyway") : `Add ${noun}`;

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        setAttempted(true);
        if (problem || duplicate) {
            field.current?.focus();
            return;
        }
        if (missing && !armed) {
            setArmed(true);
            return;
        }
        const entry: WatchlistEntry = { kind, name: parsed.name, note: note.trim() || null, releases: kind === "github" && releases };
        if (await action.run(() => api.addEntry(entry))) {
            setInput("");
            setNote("");
            setChosenKind(null);
            setChoosing(false);
            setReleases(true);
            setAttempted(false);
            setArmed(false);
            if (params.get("add")) navigate("/watchlist", { replace: true });
            toast("Added · first copy runs now", { tone: "ok", subject: { label: entry.name, href: itemHref(entry.kind, entry.name) } });
            onAdded(entryKey(entry));
            field.current?.focus();
        }
    };
    const shownProblem = attempted ? problem : null;
    const status = duplicate ? (
        <>
            <StatusIcon tone="warning" size={14} />
            {parsed.name} is already on the watchlist
        </>
    ) : !valid ? null : lookup?.loading ? (
        <>
            <Spinner size={12} />
            Looking it up…
        </>
    ) : verdict ? (
        <>
            <StatusIcon tone={verdict.tone} size={14} />
            {verdict.text}
        </>
    ) : null;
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
                        setChosenKind(null);
                        setChoosing(false);
                        setAttempted(false);
                        setArmed(false);
                        action.clearError();
                    }}
                    placeholder="owner/name or URL"
                    aria-label="Repository or model to add"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoComplete="off"
                    aria-invalid={shownProblem ? true : undefined}
                    aria-describedby="add-problem add-lookup"
                />
                {open ? (
                    <button type="submit" className={missing || duplicate ? "btn add-button" : "btn primary add-button"} disabled={action.busy || duplicate}>
                        {action.busy ? <Spinner /> : null}
                        {label}
                    </button>
                ) : null}
            </div>
            {open ? (
                <div className="add-options">
                    {detected && !choosing ? (
                        <button type="button" className="kind-chip" onClick={() => setChoosing(true)} aria-label={`${KIND_LABEL[kind]}: change`} title="Change the site">
                            <KindIcon kind={kind} size={13} />
                            {KIND_LABEL[kind]}
                            <IconChevronDown size={12} className="icon faint" />
                        </button>
                    ) : (
                        <Segmented
                            label="Kind"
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
                    )}
                    <span id="add-lookup" className={duplicate ? "add-lookup tone-warning" : verdict ? `add-lookup tone-${verdict.tone}` : "add-lookup"} aria-live="polite">
                        {status}
                    </span>
                    <input className="input add-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note (optional)" aria-label="Note" />
                    {kind === "github" ? <Switch checked={releases} onChange={setReleases} label="Keep releases" /> : null}
                </div>
            ) : null}
            <p id="add-problem" className="form-error" aria-live="polite">
                {shownProblem ?? action.error ?? ""}
            </p>
        </form>
    );
}

/** The watchlist as a table in the Overview's style. A removed row stays, dimmed, with Undo, until the page is left. */
function Entries({ entries, highlight, onChanged }: { entries: WatchlistEntry[]; highlight: string | null; onChanged: () => void }) {
    const listRef = useRef<HTMLUListElement>(null);
    const overview = useOverview();
    const summaries = new Map(overview.data?.items.map((item) => [entryKey(item), item]) ?? []);
    const [removed, setRemoved] = useState<Map<string, WatchlistEntry>>(new Map());
    const live = new Set(entries.map(entryKey));
    const rows = [...entries, ...[...removed.values()].filter((entry) => !live.has(entryKey(entry)))].sort((a, b) => a.name.localeCompare(b.name));

    useEffect(() => {
        if (!highlight) return;
        listRef.current?.querySelector(`[data-key="${CSS.escape(highlight)}"]`)?.scrollIntoView({ block: "nearest" });
    }, [highlight, entries]);

    if (rows.length === 0) return <Empty>Nothing watched yet</Empty>;

    const remove = async (target: WatchlistEntry) => {
        try {
            await api.removeEntry(target.kind, target.name);
        } catch (error) {
            toast(`Couldn't stop watching: ${error instanceof Error ? error.message : String(error)}`, { tone: "danger", subject: { label: target.name } });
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
            toast(`Couldn't watch it again: ${error instanceof Error ? error.message : String(error)}`, { tone: "danger", subject: { label: target.name } });
            return;
        }
        setRemoved((previous) => {
            const next = new Map(previous);
            next.delete(entryKey(target));
            return next;
        });
        onChanged();
        window.setTimeout(() => listRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(entryKey(target))}"] .entry-name`)?.focus(), 300);
    };
    return (
        <ul className="list entry-list" ref={listRef} aria-label="Watched items">
            <li className="list-head entry-head" aria-hidden="true">
                <span />
                <span>Item</span>
                <span>Note</span>
                <span>Releases</span>
                <span />
            </li>
            {rows.map((entry) => {
                const key = entryKey(entry);
                return removed.has(key) && !live.has(key) ? (
                    <RemovedRow key={key} entry={entry} onUndo={() => void undo(entry)} />
                ) : (
                    <EntryRow
                        key={key}
                        entry={entry}
                        summary={summaries.get(key) ?? null}
                        highlighted={highlight === key}
                        onChanged={onChanged}
                        onRemove={() => void remove(entry)}
                    />
                );
            })}
        </ul>
    );
}

function RemovedRow({ entry, onUndo }: { entry: WatchlistEntry; onUndo: () => void }) {
    const undo = useRef<HTMLButtonElement>(null);
    useEffect(() => undo.current?.focus(), []);
    return (
        <li className="list-row entry removed" data-key={entryKey(entry)}>
            <KindIcon kind={entry.kind} />
            <span className="entry-item">
                <span className="entry-name">{entry.name}</span>
            </span>
            <span className="entry-removed" role="status">
                Removed · copies stay
            </span>
            <span />
            <span className="entry-actions">
                <button ref={undo} type="button" className="btn sm" onClick={onUndo}>
                    Undo
                </button>
            </span>
        </li>
    );
}

/** A watched item's settings: the note edits in place, the releases switch saves at once. */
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
    // The switch shows the new value while it saves, and goes back if saving fails.
    const [releases, setReleases] = useState(entry.releases);
    const [savedReleases, setSavedReleases] = useState(false);
    useEffect(() => setReleases(entry.releases), [entry.releases]);
    useEffect(() => {
        if (!savedReleases) return;
        const timer = window.setTimeout(() => setSavedReleases(false), 1800);
        return () => window.clearTimeout(timer);
    }, [savedReleases]);
    const noteAction = useAction();
    const releasesAction = useAction();
    const editButton = useRef<HTMLButtonElement>(null);
    const row = useRef<HTMLLIElement>(null);
    const github = entry.kind === "github";
    const formId = `edit-${entryKey(entry).replace(/[^a-z0-9-]/gi, "-")}`;
    const backToEdit = () => window.setTimeout(() => editButton.current?.focus());
    const edit = () => {
        setNote(entry.note ?? "");
        noteAction.clearError();
        setEditing(true);
        window.setTimeout(() => revealAboveBottomBar(row.current), 50);
    };
    const cancel = () => {
        setEditing(false);
        backToEdit();
    };
    const save = async (event: FormEvent) => {
        event.preventDefault();
        const next = note.trim() || null;
        if (next === entry.note) {
            cancel();
            return;
        }
        if (await noteAction.run(() => api.editEntry(entry.kind, entry.name, { note: next, releases: entry.releases }))) {
            setEditing(false);
            backToEdit();
            onChanged();
        }
    };
    const toggleReleases = (value: boolean) => {
        setReleases(value);
        setSavedReleases(false);
        void releasesAction.run(() => api.editEntry(entry.kind, entry.name, { note: entry.note, releases: value })).then((ok) => {
            if (ok) {
                setSavedReleases(true);
                onChanged();
            } else {
                setReleases(!value);
                toast("Couldn't change releases", { tone: "danger", subject: { label: entry.name } });
            }
        });
    };
    const className = ["list-row", "entry", highlighted ? "highlight" : "", editing ? "editing" : ""].filter(Boolean).join(" ");
    return (
        <li className={className} data-key={entryKey(entry)} ref={row}>
            <KindIcon kind={entry.kind} />
            <span className="entry-item">
                <Link className="entry-name" href={itemHref(entry.kind, entry.name)} data-row>
                    {entry.name}
                </Link>
                {status ? <span className={`status-dot small ${status.tone}`} role="img" aria-label={status.label} title={status.label} /> : null}
            </span>
            <span className="entry-note-cell">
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
                        {noteAction.error ? <span className="form-error">{noteAction.error}</span> : null}
                    </form>
                ) : entry.note ? (
                    <span className="entry-note" title={entry.note}>
                        {entry.note}
                    </span>
                ) : (
                    <span className="faint">—</span>
                )}
            </span>
            <span className="entry-releases" title={github ? undefined : "Models have no releases"}>
                {github ? (
                    <>
                        <Switch checked={releases} onChange={toggleReleases} label={releases ? "kept" : "off"} ariaLabel={`Keep releases for ${entry.name}`} />
                        {savedReleases ? (
                            <span className="saved-inline" role="status">
                                <IconCheck size={12} />
                                Saved
                            </span>
                        ) : null}
                    </>
                ) : (
                    <span className="faint">—</span>
                )}
            </span>
            <span className="entry-actions">
                {/* Keyed apart: reusing the Edit button as Save would submit the form from the click on Edit. */}
                {editing ? (
                    <Fragment key="editing">
                        <button type="submit" form={formId} className="btn icon sm primary" disabled={noteAction.busy} aria-label={`Save the note for ${entry.name}`} title="Save">
                            {noteAction.busy ? <Spinner size={12} /> : <IconCheck size={14} />}
                        </button>
                        <button type="button" className="btn icon sm ghost" onClick={cancel} aria-label="Cancel" title="Cancel">
                            <IconX size={14} />
                        </button>
                    </Fragment>
                ) : (
                    <Fragment key="idle">
                        <button ref={editButton} type="button" className="btn icon sm ghost" onClick={edit} aria-label={`Edit the note for ${entry.name}`} title="Edit the note">
                            <IconPencil size={14} />
                        </button>
                        <button type="button" className="btn icon sm ghost" onClick={onRemove} aria-label={`Stop watching ${entry.name}`} title="Stop watching; the copies stay">
                            <IconTrash size={14} />
                        </button>
                    </Fragment>
                )}
            </span>
        </li>
    );
}
