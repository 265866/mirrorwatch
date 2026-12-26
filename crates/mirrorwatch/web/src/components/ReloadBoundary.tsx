import { Button, ErrorState } from "pergola";
import { Component, type ReactNode } from "react";

/** A script of this build that the server didn't give. */
export class MissingScript extends Error {}

/** What each browser calls an import it couldn't fetch: Chromium and Firefox, then Safari. */
const FAILED_IMPORT = /dynamically imported module|importing a module script failed/i;

/** `error` as a `MissingScript` that says `what` when a script couldn't be fetched. One that a script threw is returned as it is. */
export function asMissingScript(error: unknown, what: string): unknown {
    return error instanceof TypeError && FAILED_IMPORT.test(error.message) ? new MissingScript(what, { cause: error }) : error;
}

/**
 * Shows a Reload button in place of a part of the app that failed. A missing script means the page
 * was left open across an upgrade, since the new build no longer has the old one's.
 */
export class ReloadBoundary extends Component<{ page?: string; children: ReactNode }, { error: unknown; failed: boolean }> {
    override state: { error: unknown; failed: boolean } = { error: undefined, failed: false };

    static getDerivedStateFromError(error: unknown) {
        return { error, failed: true };
    }

    /** Another page is another try. */
    override componentDidUpdate(before: { page?: string }) {
        if (this.state.failed && before.page !== this.props.page) this.setState({ error: undefined, failed: false });
    }

    override render() {
        if (!this.state.failed) return this.props.children;
        const missing = this.state.error instanceof MissingScript;
        return (
            <ErrorState
                title={missing ? "This view couldn't load" : "Something went wrong in this view."}
                error={missing ? "mirrorwatch may have been updated since you opened the page." : undefined}
                action={
                    <Button size="sm" onClick={() => window.location.reload()}>
                        Reload
                    </Button>
                }
            />
        );
    }
}
