import { EmptyState, LinkButton, Page } from "pergola";

export function NotFoundPage() {
    return (
        <Page
            title="Not found"
            headline={
                <EmptyState
                    look="page"
                    title="No page here"
                    action={
                        <LinkButton variant="primary" href="/">
                            Back to overview
                        </LinkButton>
                    }
                >
                    {window.location.pathname}
                </EmptyState>
            }
        />
    );
}
