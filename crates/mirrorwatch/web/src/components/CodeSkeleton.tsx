import { Skeleton } from "pergola";

const WIDTHS = ["34%", "58%", "46%", null, "28%", "64%", "52%", "40%", null, "22%", "61%", "48%", "36%", null, "55%", "30%"];

/** Placeholder lines shaped like code: a line-number gutter and uneven bars at the code's 20 px line height. */
export function CodeSkeleton({ lines = 16 }: { lines?: number }) {
    return (
        <div className="code-skeleton" aria-hidden="true">
            {Array.from({ length: lines }, (_, index) => {
                const width = WIDTHS[index % WIDTHS.length];
                return (
                    <div className="code-skeleton-line" key={index}>
                        <span className="line-number">{index + 1}</span>
                        {width ? <Skeleton width={width} height={10} /> : null}
                    </div>
                );
            })}
        </div>
    );
}
