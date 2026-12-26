import "./dom";
import { afterAll, afterEach, beforeAll } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const { ConfirmHost, PergolaProvider } = await import("pergola");
const { Link } = await import("../src/lib/router");

/** What the service answers, by path. A string is the error of a failed read. */
export const answers: Record<string, unknown> = {};
const realFetch = globalThis.fetch;
beforeAll(() => {
    globalThis.fetch = (async (path: string) => {
        const answer = answers[path];
        return typeof answer === "string" ? Response.json({ error: answer }, { status: 502 }) : Response.json(answer ?? null);
    }) as unknown as typeof fetch;
});
afterAll(() => {
    globalThis.fetch = realFetch;
});

let root: Root | null = null;
afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    document.body.replaceChildren();
});

/** Draws a page as the app does, and waits for its first reads. */
export async function draw(page: ReactNode) {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
        root?.render(
            <PergolaProvider link={Link}>
                {page}
                <ConfirmHost />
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

/** Types into a field. React finds no `input` event in this DOM, and reads the focused field on `keyup`. */
export async function type(input: HTMLInputElement | null, value: string) {
    await act(async () => {
        input?.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
        input?.dispatchEvent(new Event("keyup", { bubbles: true }));
    });
}
