import { lazy, Suspense, type ComponentProps } from "react";
import { SkeletonList } from "./ui";

export type { DiffLinks, LineRange } from "./Diff";

// The diff renderer and Shiki are most of the bundle; only code and diff views load them.
const loadDiff = () => import("./Diff");
const LazyFileView = lazy(() => loadDiff().then((module) => ({ default: module.FileView })));
const LazyPatchView = lazy(() => loadDiff().then((module) => ({ default: module.PatchView })));
const LazyTextDiff = lazy(() => loadDiff().then((module) => ({ default: module.TextDiff })));

const fallback = <SkeletonList rows={10} meta={false} />;

export function FileView(props: ComponentProps<typeof LazyFileView>) {
    return (
        <Suspense fallback={fallback}>
            <LazyFileView {...props} />
        </Suspense>
    );
}

export function PatchView(props: ComponentProps<typeof LazyPatchView>) {
    return (
        <Suspense fallback={fallback}>
            <LazyPatchView {...props} />
        </Suspense>
    );
}

export function TextDiff(props: ComponentProps<typeof LazyTextDiff>) {
    return (
        <Suspense fallback={fallback}>
            <LazyTextDiff {...props} />
        </Suspense>
    );
}
