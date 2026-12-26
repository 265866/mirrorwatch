import { lazy, Suspense, type ComponentProps } from "react";
import { MissingScript, ReloadBoundary } from "./ReloadBoundary";
import { SkeletonList } from "./ui";

export type { DiffLinks, LineRange } from "./Diff";

type DiffModule = typeof import("./Diff");

// The diff renderer and Shiki are most of the bundle; only code and diff views load them. Once
// loaded, the components render directly: React holds a suspended tree back for about 300 ms
// before showing it, which would flash the fallback on every view even with the module at hand.
let loaded: DiffModule | null = null;
const loadDiff = () =>
    import("./Diff").then(
        (module) => {
            loaded = module;
            return module;
        },
        (error: unknown) => {
            throw new MissingScript("the diff renderer didn't load", { cause: error });
        },
    );
const LazyFileView = lazy(() => loadDiff().then((module) => ({ default: module.FileView })));
const LazyPatchView = lazy(() => loadDiff().then((module) => ({ default: module.PatchView })));
const LazyTextDiff = lazy(() => loadDiff().then((module) => ({ default: module.TextDiff })));

const fallback = <SkeletonList rows={10} meta={false} />;

export function FileView(props: ComponentProps<typeof LazyFileView>) {
    return (
        <ReloadBoundary>
            {loaded ? (
                <loaded.FileView {...props} />
            ) : (
                <Suspense fallback={fallback}>
                    <LazyFileView {...props} />
                </Suspense>
            )}
        </ReloadBoundary>
    );
}

export function PatchView(props: ComponentProps<typeof LazyPatchView>) {
    return (
        <ReloadBoundary>
            {loaded ? (
                <loaded.PatchView {...props} />
            ) : (
                <Suspense fallback={fallback}>
                    <LazyPatchView {...props} />
                </Suspense>
            )}
        </ReloadBoundary>
    );
}

export function TextDiff(props: ComponentProps<typeof LazyTextDiff>) {
    return (
        <ReloadBoundary>
            {loaded ? (
                <loaded.TextDiff {...props} />
            ) : (
                <Suspense fallback={fallback}>
                    <LazyTextDiff {...props} />
                </Suspense>
            )}
        </ReloadBoundary>
    );
}

/**
 * Loads the diff renderer soon after the first paint, so the first code or diff view doesn't wait
 * on it. If it can't load, that view says so.
 */
export function preloadDiff() {
    setTimeout(() => void loadDiff().catch(() => undefined), 300);
}
