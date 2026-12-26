import "./dom";
import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const { ConfirmHost, PergolaProvider, ToastHost } = await import("pergola");
const { Link } = await import("../src/lib/router");
const { cache } = await import("../src/lib/data");

/**
 * What the service answers, by path, with the method before it for a write. A string is the error of a
 * failed request. A function gets the body, and may answer later or with a whole `Response`.
 */
export const answers: Record<string, unknown> = {};
/** Every write, and what it held. */
export const writes: { to: string; body: unknown }[] = [];
export const DONE = () => new Response(null, { status: 204 });

const realFetch = globalThis.fetch;
beforeAll(() => {
    globalThis.fetch = (async (path: string, { method = "GET", body }: { method?: string; body?: string } = {}) => {
        const to = method === "GET" ? path : `${method} ${path}`;
        const sent: unknown = body && JSON.parse(body);
        if (method !== "GET") writes.push({ to, body: sent });
        const given = answers[to];
        const answer: unknown = typeof given === "function" ? await given(sent) : given;
        if (answer instanceof Response) return answer;
        return typeof answer === "string" ? Response.json({ error: answer }, { status: 502 }) : Response.json(answer ?? null);
    }) as unknown as typeof fetch;
});
beforeEach(() => {
    for (const path of Object.keys(answers)) delete answers[path];
    writes.length = 0;
});

/** An answer that comes only once it is let go. */
export function held<T>(answer: T) {
    const { promise, resolve } = Promise.withResolvers<T>();
    const ask = Object.assign(() => promise, { release: async (other = answer) => { resolve(other); await settle(); } });
    return ask;
}
afterAll(() => {
    globalThis.fetch = realFetch;
});

let root: Root | null = null;
afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    document.body.replaceChildren();
    cache.clear();
});

/** Draws a page as the app does, and waits for its first reads. */
export async function draw(page: ReactNode) {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
        root?.render(
            <PergolaProvider link={Link}>
                {page}
                <ConfirmHost />
                <ToastHost />
            </PergolaProvider>,
        ),
    );
    await settle();
}

export const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

export async function press(name: string) {
    const button = [...document.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === name);
    if (!button) throw new Error(`no button ${name}`);
    await act(async () => button.click());
    await settle();
}

export const field = (label: string) => {
    const id = [...document.querySelectorAll("label")].find((one) => one.textContent === label)?.htmlFor;
    return document.querySelector<HTMLInputElement>(id ? `[id="${id}"]` : `[aria-label="${label}"]`);
};

export async function key(input: HTMLElement | null, name: string) {
    await act(async () => input?.focus());
    await act(async () => input?.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
    await settle();
}

export async function leave(input: HTMLElement | null) {
    await act(async () => input?.blur());
    await settle();
}

/** What the page says. */
export const words = () => document.body.textContent ?? "";

/** Types into a field. React finds no `input` event in this DOM, and reads the focused field on `keyup`. */
export async function type(input: HTMLInputElement | null, value: string) {
    await act(async () => {
        input?.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
        input?.dispatchEvent(new Event("keyup", { bubbles: true }));
    });
}
