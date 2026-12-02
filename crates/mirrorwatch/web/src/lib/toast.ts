import { useSyncExternalStore } from "react";
import type { Tone } from "./status";

export interface Toast {
    id: number;
    message: string;
    tone: Tone | null;
    action?: { label: string; href: string };
}

const LIFETIME_MS = 4000;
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

/** Confirms an action in a small note at the bottom of the window, gone after 4 s. */
export function toast(message: string, options: { tone?: Tone; action?: Toast["action"] } = {}) {
    const id = nextId++;
    toasts = [...toasts.slice(-1), { id, message, tone: options.tone ?? null, action: options.action }];
    emit();
    window.setTimeout(() => dismissToast(id), LIFETIME_MS);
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
