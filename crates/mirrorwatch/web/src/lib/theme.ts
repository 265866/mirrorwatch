import { useSyncExternalStore } from "react";

export type ThemeChoice = "system" | "dark" | "light";
export type Theme = "dark" | "light";

const KEY = "mirrorwatch.theme";
const media = window.matchMedia("(prefers-color-scheme: light)");
const listeners = new Set<() => void>();

function readChoice(): ThemeChoice {
    try {
        const saved = localStorage.getItem(KEY);
        if (saved === "dark" || saved === "light") return saved;
    } catch {
        // Storage can be off, as in some private windows; follow the system then.
    }
    return "system";
}

let choice = readChoice();

function resolve(): Theme {
    if (choice === "system") return media.matches ? "light" : "dark";
    return choice;
}

let theme = resolve();

function apply() {
    theme = resolve();
    document.documentElement.dataset.theme = theme;
    for (const listener of listeners) listener();
}

media.addEventListener("change", () => {
    if (choice === "system") apply();
});

export function setThemeChoice(next: ThemeChoice) {
    choice = next;
    try {
        if (next === "system") localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, next);
    } catch {
        // Not saved; the choice still holds for this tab.
    }
    apply();
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function useThemeChoice() {
    return useSyncExternalStore(subscribe, () => choice);
}

/** The theme the page shows, for components that can't read CSS, such as the code highlighter. */
export function useTheme() {
    return useSyncExternalStore(subscribe, () => theme);
}
