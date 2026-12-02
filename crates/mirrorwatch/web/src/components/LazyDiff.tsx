import { lazy, Suspense, type ComponentProps } from "react";
import { SkeletonRows } from "./ui";

// The diff renderer and Shiki are most of the bundle; only code and diff views load them.
const loadDiff = () => import("./Diff");
const LazyFileView = lazy(() => loadDiff().then((module) => ({ default: module.FileView })));
const LazyPatchView = lazy(() => loadDiff().then((module) => ({ default: module.PatchView })));

export function FileView(props: ComponentProps<typeof LazyFileView>) {
    return (
        <Suspense fallback={<SkeletonRows rows={6} />}>
            <LazyFileView {...props} />
        </Suspense>
    );
}

export function PatchView(props: ComponentProps<typeof LazyPatchView>) {
    return (
        <Suspense fallback={<SkeletonRows rows={6} />}>
            <LazyPatchView {...props} />
        </Suspense>
    );
}
