import { useSyncExternalStore } from "react";
import type { Tone } from "./status";

export interface ToastAction {
    label: string;
    /** A link, or a callback such as Undo. */
    href?: string;
    run?: () => void;
}

export interface Toast {
    id: number;
    /** An item the message is about, shown first; a link unless the page already shows it. */
    subject?: { label: string; href?: string };
    message: string;
    tone: Tone | null;
    action?: ToastAction;
    /** The item it is about, as `kind:name`: a newer toast about it replaces this one, and opening it clears this one. */
    about?: string;
}

const PHONE = window.matchMedia("(max-width: 767px)");
let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
    for (const listener of listeners) listener();
}

export function dismissToast(id: number) {
    toasts = toasts.filter((toast) => toast.id !== id);
    emit();
}

/** Clears the toasts about an item, as when it is opened: the page itself now says it. */
export function clearToastsAbout(about: string) {
    const kept = toasts.filter((toast) => toast.about !== about);
    if (kept.length === toasts.length) return;
    toasts = kept;
    emit();
}

/**
 * Confirms an action in one line at the bottom of the window. At most two show, and a newer one
 * about the same item replaces the older. A success or info toast goes after 4 s (3 s on a phone,
 * where it sits over the list; 6 s with Undo); a warning or error stays until dismissed.
 */
export function toast(message: string, options: { tone?: Tone; subject?: Toast["subject"]; action?: ToastAction; about?: string } = {}) {
    const id = nextId++;
    const tone = options.tone ?? null;
    const others = options.about ? toasts.filter((toast) => toast.about !== options.about) : toasts;
    toasts = [...others.slice(-1), { id, message, tone, subject: options.subject, action: options.action, about: options.about }];
    emit();
    if (tone === "warning" || tone === "danger") return;
    window.setTimeout(() => dismissToast(id), options.action?.run ? 6000 : PHONE.matches ? 3000 : 4000);
}

export function useToasts() {
    return useSyncExternalStore(
        (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        () => toasts,
    );
}
