import type { ReactNode } from "react";

/**
 * The small part of Markdown release notes use: paragraphs, headings, bullet and numbered lists,
 * `code`, **bold**, [links](…) and bare URLs. Anything else shows as its text. No HTML passes through.
 */
export function Markdown({ text }: { text: string }) {
    const blocks: ReactNode[] = [];
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let paragraph: string[] = [];
    let list: { ordered: boolean; items: string[] } | null = null;
    const flushParagraph = () => {
        if (paragraph.length > 0) blocks.push(<p key={blocks.length}>{inline(paragraph.join(" "))}</p>);
        paragraph = [];
    };
    const flushList = () => {
        if (!list) return;
        const items = list.items.map((item, index) => <li key={index}>{inline(item)}</li>);
        blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>);
        list = null;
    };
    for (const raw of lines) {
        const line = raw.trim();
        const bullet = /^[-*+]\s+(.*)$/.exec(line);
        const numbered = /^\d+[.)]\s+(.*)$/.exec(line);
        const heading = /^#{1,6}\s+(.*)$/.exec(line);
        if (!line) {
            flushParagraph();
            flushList();
        } else if (bullet?.[1] !== undefined || numbered?.[1] !== undefined) {
            flushParagraph();
            const ordered = numbered !== null;
            if (list && list.ordered !== ordered) flushList();
            list ??= { ordered, items: [] };
            list.items.push((bullet?.[1] ?? numbered?.[1] ?? "").trim());
        } else if (heading?.[1] !== undefined) {
            flushParagraph();
            flushList();
            blocks.push(
                <p key={blocks.length} className="md-heading">
                    {inline(heading[1])}
                </p>,
            );
        } else if (list && /^\s{2,}/.test(raw)) {
            list.items[list.items.length - 1] += ` ${line}`;
        } else {
            flushList();
            paragraph.push(line);
        }
    }
    flushParagraph();
    flushList();
    return <div className="markdown">{blocks}</div>;
}

const INLINE = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?])/g;

function inline(text: string): ReactNode[] {
    return text.split(INLINE).map((part, index) => {
        if (index % 2 === 0) return part;
        if (part.startsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
        if (part.startsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
        const link = /^\[([^\]]+)\]\((.+)\)$/.exec(part);
        const href = link ? link[2] : part;
        return (
            <a key={index} className="link" href={href} target="_blank" rel="noreferrer noopener">
                {link ? link[1] : part.replace(/^https?:\/\//, "")}
            </a>
        );
    });
}
