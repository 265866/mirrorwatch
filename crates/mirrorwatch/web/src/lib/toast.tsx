import { toast, type ToastOptions } from "pergola";
import type { ReactNode } from "react";
import { Link } from "./router";
import type { Tone } from "./status";

const TONE: Record<Tone, ToastOptions["tone"]> = { ok: "ok", warning: "warning", danger: "danger", gone: "warning", neutral: "info" };

/**
 * Says what became of an item: its name, as a link unless the page already shows it, then `message`.
 * A newer toast about the same item takes the place of the older one.
 */
export function toastItem(item: { label: string; href?: string }, message: ReactNode, tone: Tone, about?: string) {
    toast({
        tone: TONE[tone],
        about,
        title: (
            <>
                {item.href ? (
                    <Link className="link" href={item.href}>
                        {item.label}
                    </Link>
                ) : (
                    <strong>{item.label}</strong>
                )}
                {" · "}
                {message}
            </>
        ),
    });
}
