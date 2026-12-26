import { Component, type ReactNode } from "react";
import { IconCircleAlert } from "./icons";

/**
 * Shows a Reload button in place of a part of the app that couldn't load. That happens in a page
 * left open across an upgrade, since the new build no longer has the old one's scripts.
 */
export class ReloadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    override render() {
        if (!this.state.failed) return this.props.children;
        return (
            <div className="error-state" role="alert">
                <IconCircleAlert size={15} />
                <span>This view couldn't load. mirrorwatch may have been updated since you opened the page.</span>
                <button type="button" className="btn sm" onClick={() => window.location.reload()}>
                    Reload
                </button>
            </div>
        );
    }
}
