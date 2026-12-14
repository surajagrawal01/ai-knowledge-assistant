// Renders the answer text, turning each [S1] marker into a clickable citation chip.
import type { ReactNode } from "react";
import type { Citation } from "@/lib/types";

const MARKERS = /\[(S\d+(?:, S\d+)*)\]/g;

export function AnswerText({ answer, citations, onSelect }: { answer: string; citations: Citation[]; onSelect: (sourceId: string) => void }) {
    const byId = new Map(citations.map((c) => [c.sourceId, c]));
    const parts: ReactNode[] = [];
    let last = 0;
    for (const match of answer.matchAll(MARKERS)) {
        parts.push(answer.slice(last, match.index));
        for (const id of match[1]!.split(", ")) {
            const c = byId.get(id);
            parts.push(
                c ? (
                    <button
                        key={`${match.index}-${id}`}
                        type="button"
                        onClick={() => onSelect(id)}
                        title={c.label}
                        className="mx-0.5 inline-block rounded bg-blue-100 px-1.5 py-0.5 align-baseline text-xs font-medium text-blue-800 hover:bg-blue-200 dark:bg-blue-950 dark:text-blue-300"
                    >
                        {shortLabel(c)}
                    </button>
                ) : (
                    <span key={`${match.index}-${id}`} className="text-xs text-neutral-400">[{id}]</span>
                ),
            );
        }
        last = match.index + match[0].length;
    }
    parts.push(answer.slice(last));
    return <p className="leading-7">{parts}</p>;
}

// "Warranty Policy p.2 §3.1" or "FAQ" for the chip; the full label is in the tooltip.
function shortLabel(c: Citation): string {
    return [c.docTitle, c.page !== null ? `p.${c.page}` : null, c.section !== null ? `§${c.section}` : null].filter(Boolean).join(" ");
}
