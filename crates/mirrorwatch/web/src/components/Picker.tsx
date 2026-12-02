import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { IconCheck, IconChevronDown } from "./icons";

export interface PickerOption<T extends string> {
    value: T;
    /** What the row and the button show. */
    label: ReactNode;
    /** Small chips after the label, such as "newest" or "master force-pushed". */
    chips?: ReactNode;
    /** Rows with the same group sit under one heading, such as Branches and Tags. */
    group?: string;
}

/**
 * A themed select: a button that opens a list. Arrow keys, Home and End move, Enter picks, Escape
 * and Tab close. It replaces the native select, whose open list the page can't style.
 */
export function Picker<T extends string>({
    label,
    value,
    options,
    onChange,
    mono,
    placeholder,
    buttonChips,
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
    className?: string;
}) {
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(0);
    const [alignRight, setAlignRight] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    const list = useRef<HTMLDivElement>(null);
    const id = useId();
    const selectedIndex = options.findIndex((option) => option.value === value);
    const selected = options[selectedIndex];

    const show = () => {
        setActive(Math.max(0, selectedIndex));
        setOpen(true);
    };
    const close = (refocus: boolean) => {
        setOpen(false);
        if (refocus) button.current?.focus();
    };
    const pick = (index: number) => {
        const option = options[index];
        if (!option) return;
        close(true);
        if (option.value !== value) onChange(option.value);
    };

    useLayoutEffect(() => {
        if (!open || !list.current || !root.current) return;
        const left = root.current.getBoundingClientRect().left;
        setAlignRight(left + list.current.offsetWidth > document.documentElement.clientWidth - 8);
        list.current.focus();
    }, [open]);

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

    const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
        const last = options.length - 1;
        const moves: Record<string, number> = {
            ArrowDown: Math.min(last, active + 1),
            ArrowUp: Math.max(0, active - 1),
            Home: 0,
            End: last,
            PageDown: Math.min(last, active + 8),
            PageUp: Math.max(0, active - 8),
        };
        const move = moves[event.key];
        if (move !== undefined) {
            event.preventDefault();
            setActive(move);
        } else if (event.key === "Enter" || event.key === " ") {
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
                <div
                    ref={list}
                    id={`${id}-list`}
                    className={alignRight ? "picker-list right" : "picker-list"}
                    role="listbox"
                    aria-label={label}
                    tabIndex={-1}
                    aria-activedescendant={`${id}-${active}`}
                    onKeyDown={onListKey}
                >
                    {options.map((option, index) => {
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
            ) : null}
        </div>
    );
}
