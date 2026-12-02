import { Page } from "../components/Shell";
import { Link } from "../lib/router";

export function NotFoundPage() {
    return (
        <Page title="Not found">
            <div className="not-found">
                <p className="not-found-code mono">404</p>
                <h1 tabIndex={-1}>No page here</h1>
                <p className="mono muted">{window.location.pathname}</p>
                <div className="not-found-actions">
                    <Link className="btn primary" href="/">
                        Back to overview
                    </Link>
                </div>
            </div>
        </Page>
    );
}
