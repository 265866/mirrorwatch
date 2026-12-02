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

/**
 * Confirms an action in one line at the bottom of the window. At most two show; each goes after
 * 4 s, or 3 s on a phone, where it sits over the list. One with Undo stays 6 s.
 */
export function toast(message: string, options: { tone?: Tone; subject?: Toast["subject"]; action?: ToastAction } = {}) {
    const id = nextId++;
    toasts = [...toasts.slice(-1), { id, message, tone: options.tone ?? null, subject: options.subject, action: options.action }];
    emit();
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
