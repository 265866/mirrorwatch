import { Component, type ReactNode } from "react";
import { IconCircleAlert } from "./icons";

/** A script of this build that the server didn't give. */
export class MissingScript extends Error {}

/**
 * Shows a Reload button in place of a part of the app that failed. A missing script means the page
 * was left open across an upgrade, since the new build no longer has the old one's.
 */
export class ReloadBoundary extends Component<{ children: ReactNode }, { error: unknown; failed: boolean }> {
    override state: { error: unknown; failed: boolean } = { error: undefined, failed: false };

    static getDerivedStateFromError(error: unknown) {
        return { error, failed: true };
    }

    override render() {
        if (!this.state.failed) return this.props.children;
        return (
            <div className="error-state" role="alert">
                <IconCircleAlert size={15} />
                <span>
                    {this.state.error instanceof MissingScript
                        ? "This view couldn't load. mirrorwatch may have been updated since you opened the page."
                        : "Something went wrong in this view."}
                </span>
                <button type="button" className="btn sm" onClick={() => window.location.reload()}>
                    Reload
                </button>
            </div>
        );
    }
}
