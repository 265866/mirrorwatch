/** Reads one value of an answer. It throws a `BadAnswer` when the value isn't what the page needs. */
export type Shape<T> = (value: unknown, at: string) => T;

/** The service answered, but not with what was asked for. The page treats it as a failed read. */
export class BadAnswer extends Error {}

function refuse(at: string, wanted: string): never {
    throw new BadAnswer(`The service sent an answer this page can't read: ${at || "it"} isn't ${wanted}`);
}

export const text: Shape<string> = (value, at) => (typeof value === "string" ? value : refuse(at, "text"));
export const number: Shape<number> = (value, at) => (typeof value === "number" && Number.isFinite(value) ? value : refuse(at, "a number"));
export const flag: Shape<boolean> = (value, at) => (typeof value === "boolean" ? value : refuse(at, "true or false"));
export const time: Shape<string> = (value, at) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : refuse(at, "a time"));

export const nullable =
    <T>(shape: Shape<T>): Shape<T | null> =>
    (value, at) =>
        value === null ? null : shape(value, at);

export const optional =
    <T>(shape: Shape<T>): Shape<T | undefined> =>
    (value, at) =>
        value === undefined ? undefined : shape(value, at);

export const list =
    <T>(shape: Shape<T>): Shape<T[]> =>
    (value, at) =>
        Array.isArray(value) ? value.map((one, index) => shape(one, `${at}[${index}]`)) : refuse(at, "a list");

/** One of the words the page knows. A word it doesn't know becomes `other`, or is refused without one. */
export const word =
    <T extends string>(words: readonly T[], other?: T): Shape<T> =>
    (value, at) =>
        words.find((one) => one === value) ?? (typeof value === "string" && other !== undefined ? other : refuse(at, words.join(" or ")));

/** An answer that names what it is about. One about something else counts as a failed read, whatever else it holds. */
export const about =
    <T>(shape: Shape<T>, what: string, isAsked: (answer: T) => boolean): Shape<T> =>
    (value, at) => {
        const answer = shape(value, at);
        if (!isAsked(answer)) throw new BadAnswer(`The service answered about something other than ${what}`);
        return answer;
    };

/** An object with at least these fields. The others pass as they are, so the service can add some. */
export const object =
    <T>(fields: { [K in keyof T]-?: Shape<T[K]> }): Shape<T> =>
    (value, at) => {
        if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse(at, "an object");
        const given = value as Record<string, unknown>;
        const read = Object.entries(fields as Record<string, Shape<unknown>>).map(([key, shape]): [string, unknown] => [key, shape(given[key], at ? `${at}.${key}` : key)]);
        return { ...given, ...Object.fromEntries(read) } as T;
    };
