import { formatCount, toast } from "pergola";
import { createElement } from "react";
import { api, errorText } from "../api/client";
import type { Pass } from "../api/types";
import { resource } from "./data";
import { Link } from "./router";
import { session } from "./session";
import { itemHref } from "./status";

/** The shell's badges and most pages use it, so it is read again while any page is open. */
export const overview = resource(api.overview, 30_000);

/** Set from the click on Run pass until that pass finishes. */
const passRequested = session(false);
export const usePassRequested = passRequested.use;

const PASS_POLL_MS = 1000;

/** Whether `pass` answers a request made when `before` was the newest one. A pass that runs already covers the request. */
function answers(pass: Pass | null, before: Pass | null) {
    return pass !== null && pass.finished_at !== null && (before === null || pass.id > before.id || (pass.id === before.id && before.finished_at === null));
}

/** Starts a pass, then reads the overview every second until it finishes. */
export async function runPassNow() {
    if (passRequested.get()) return;
    passRequested.set(true);
    try {
        await overview.reload();
        const before = overview.get()?.last_pass ?? null;
        await api.startPass();
        const deadline = Date.now() + 30 * 60_000;
        while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, PASS_POLL_MS));
            await overview.reload();
            const data = overview.get();
            const pass = data?.last_pass ?? null;
            if (!data || !pass || !answers(pass, before)) continue;
            const failures = pass.failures ?? 0;
            const failing = failures > 0 ? data.items.find((item) => item.watched && item.consecutive_failures > 0) : undefined;
            const checked = `Pass done · ${pass.items ?? 0} checked`;
            if (failing && failures === 1) {
                const link = createElement(Link, { key: "item", className: "link", href: itemHref(failing.kind, failing.name) }, failing.name);
                toast({ tone: "warning", title: [`${checked} · failed: `, link], about: `${failing.kind}:${failing.name}` });
            } else {
                toast({ tone: failures > 0 ? "warning" : "ok", title: failures > 0 ? `${checked} · ${formatCount(failures, "failure")}` : `${checked} · no failures` });
            }
            return;
        }
    } catch (error) {
        toast({ tone: "danger", title: "Couldn't start a pass", detail: errorText(error) });
    } finally {
        passRequested.set(false);
    }
}
