/**
 * Copies text. Over plain HTTP, such as a tailnet name without a certificate, the page isn't a
 * secure context and `navigator.clipboard` is missing, so a selected hidden textarea and the older
 * `execCommand("copy")` do it instead.
 */
export async function copyText(text: string): Promise<boolean> {
    if (window.isSecureContext && navigator.clipboard) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Denied, as in a background tab; the fallback below can still work.
        }
    }
    const active = document.activeElement;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "0";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    let copied = false;
    try {
        // Deprecated, but it is the only copy that works outside a secure context.
        copied = document.execCommand("copy");
    } catch {
        copied = false;
    }
    area.remove();
    if (active instanceof HTMLElement) active.focus({ preventScroll: true });
    return copied;
}
