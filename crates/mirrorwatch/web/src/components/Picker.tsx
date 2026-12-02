import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { IconCheck, IconChevronDown, IconSearch } from "./icons";

export interface PickerOption<T extends string> {
    value: T;
    /** What the row and the button show. */
    label: ReactNode;
    /** The text the filter matches. */
    text: string;
    /** Small chips after the label, such as "newest" or "master force-pushed". */
    chips?: ReactNode;
    /** Rows with the same group sit under one heading, such as Branches and Tags. */
    group?: string;
}

/**
 * A themed select: a button that opens a list, with a filter on top for long lists. Arrow keys,
 * Home and End move, Enter picks, Escape and Tab close. It replaces the native select, whose open
 * list the page can't style.
 */
export function Picker<T extends string>({
    label,
    value,
    options,
    onChange,
    mono,
    placeholder,
    buttonChips,
    filterable,
    filterTarget,
    className,
}: {
    /** The accessible name, such as "Snapshot". */
    label: string;
    value: T | null;
    options: PickerOption<T>[];
    onChange: (value: T) => void;
    mono?: boolean;
    /** Shown when nothing is selected, such as a pinned commit id. */
    placeholder?: ReactNode;
    /** Chips for the button in place of the selected row's. */
    buttonChips?: ReactNode;
    /** Puts a filter input on top of the list. */
    filterable?: boolean;
    /** Makes this the picker that `/` opens. */
    filterTarget?: boolean;
    className?: string;
}) {
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(0);
    const [query, setQuery] = useState("");
    const [alignRight, setAlignRight] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    const list = useRef<HTMLDivElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const id = useId();
    const needle = query.trim().toLowerCase();
    const shown = needle ? options.filter((option) => option.text.toLowerCase().includes(needle)) : options;
    const selected = options.find((option) => option.value === value);

    const show = () => {
        setQuery("");
        setActive(Math.max(0, options.findIndex((option) => option.value === value)));
        setOpen(true);
    };
    const close = (refocus: boolean) => {
        setOpen(false);
        if (refocus) button.current?.focus();
    };
    const pick = (index: number) => {
        const option = shown[index];
        if (!option) return;
        close(true);
        if (option.value !== value) onChange(option.value);
    };

    useLayoutEffect(() => {
        if (!open || !list.current || !root.current) return;
        const left = root.current.getBoundingClientRect().left;
        setAlignRight(left + list.current.offsetWidth > document.documentElement.clientWidth - 8);
        (filterable ? input.current : list.current)?.focus();
    }, [open, filterable]);

    useEffect(() => {
        if (!open) return;
        list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
    }, [open, active]);

    useEffect(() => {
        if (!open) return;
        const onPointer = (event: PointerEvent) => {
            if (event.target instanceof Node && !root.current?.contains(event.target)) close(false);
        };
        document.addEventListener("pointerdown", onPointer);
        return () => document.removeEventListener("pointerdown", onPointer);
    }, [open]);

    const onKey = (event: KeyboardEvent<HTMLElement>) => {
        const last = shown.length - 1;
        const moves: Record<string, number> = {
            ArrowDown: Math.min(last, active + 1),
            ArrowUp: Math.max(0, active - 1),
            PageDown: Math.min(last, active + 8),
            PageUp: Math.max(0, active - 8),
        };
        if (!filterable) Object.assign(moves, { Home: 0, End: last });
        const move = moves[event.key];
        if (move !== undefined) {
            event.preventDefault();
            setActive(move);
        } else if (event.key === "Enter" || (event.key === " " && !filterable)) {
            event.preventDefault();
            pick(active);
        } else if (event.key === "Escape") {
            event.preventDefault();
            close(true);
        } else if (event.key === "Tab") {
            close(false);
        }
    };

    let lastGroup: string | undefined;
    const activeId = shown[active] ? `${id}-${active}` : undefined;
    return (
        <div className={className ? `picker ${className}` : "picker"} ref={root}>
            <button
                ref={button}
                type="button"
                className={mono ? "picker-button mono" : "picker-button"}
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={open ? `${id}-list` : undefined}
                aria-label={label}
                data-filter={filterTarget ? "" : undefined}
                onClick={() => (open ? close(false) : show())}
                onKeyDown={(event) => {
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                        event.preventDefault();
                        show();
                    }
                }}
            >
                <span className="picker-value">{selected ? selected.label : placeholder}</span>
                {(buttonChips ?? selected?.chips) ? <span className="picker-chips">{buttonChips ?? selected?.chips}</span> : null}
                <IconChevronDown size={14} className="icon picker-chevron" />
            </button>
            {open ? (
                <div className={alignRight ? "picker-pop right" : "picker-pop"}>
                    {filterable ? (
                        <div className="picker-filter">
                            <IconSearch size={13} className="icon faint" />
                            <input
                                ref={input}
                                value={query}
                                onChange={(event) => {
                                    setQuery(event.target.value);
                                    setActive(0);
                                }}
                                onKeyDown={onKey}
                                placeholder={`Filter ${label.toLowerCase()}`}
                                aria-label={`Filter ${label.toLowerCase()}`}
                                aria-controls={`${id}-list`}
                                aria-activedescendant={activeId}
                                spellCheck={false}
                                autoCapitalize="off"
                                autoComplete="off"
                            />
                        </div>
                    ) : null}
                    <div
                        ref={list}
                        id={`${id}-list`}
                        className="picker-list"
                        role="listbox"
                        aria-label={label}
                        tabIndex={-1}
                        aria-activedescendant={filterable ? undefined : activeId}
                        onKeyDown={filterable ? undefined : onKey}
                    >
                        {shown.length === 0 ? <div className="picker-empty">No match</div> : null}
                        {shown.map((option, index) => {
                            const heading = option.group !== lastGroup && option.group ? option.group : null;
                            lastGroup = option.group;
                            return (
                                <div key={option.value} role="presentation">
                                    {heading ? (
                                        <div className="picker-group" role="presentation">
                                            {heading}
                                        </div>
                                    ) : null}
                                    <div
                                        id={`${id}-${index}`}
                                        data-index={index}
                                        role="option"
                                        aria-selected={option.value === value}
                                        className={index === active ? "picker-option active" : "picker-option"}
                                        onPointerMove={() => setActive(index)}
                                        onClick={() => pick(index)}
                                    >
                                        <span className="picker-check">{option.value === value ? <IconCheck size={13} /> : null}</span>
                                        <span className={mono ? "picker-option-label mono" : "picker-option-label"}>{option.label}</span>
                                        {option.chips ? <span className="picker-chips">{option.chips}</span> : null}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
