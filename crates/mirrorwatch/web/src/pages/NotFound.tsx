import { Page } from "../components/Shell";
import { Link } from "../lib/router";

export function NotFoundPage() {
    return (
        <Page title="Not found">
            <p className="card empty">
                <Link className="link" href="/">
                    Overview
                </Link>
            </p>
        </Page>
    );
}
