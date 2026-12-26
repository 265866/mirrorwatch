import { formatAges, formatDate, type FormatSettings, type Moment, useNow } from "pergola";

/** How the app writes dates and numbers. The provider takes the same. */
export const FORMAT = { locale: "en-US", hour12: false } as const satisfies FormatSettings;

/**
 * One label for each moment of a list, newest first. Two in a row that would read the same get their
 * clock time too: "17 h ago, 17:42".
 */
export function useTimeLabels(times: readonly Moment[]): string[] {
    return formatAges(times, useNow(), FORMAT);
}

/** The whole date, for a tooltip. */
export const fullDate = (at: Moment) => formatDate(at, "full", { settings: FORMAT });
