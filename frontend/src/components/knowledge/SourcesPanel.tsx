// Every chunk that was sent to the model, best first, cited ones marked ✔.
import type { RagSource } from "@/lib/types";

function where(s: RagSource): string {
    if (s.section === null) return s.sectionTitle ? `"${s.sectionTitle}"` : "";
    return [s.page !== null ? `p.${s.page}` : null, `§${s.section}`, s.sectionTitle].filter(Boolean).join(" · ");
}

export function SourcesPanel({ sources, openId, onToggle }: { sources: RagSource[]; openId: string | null; onToggle: (sourceId: string) => void }) {
    const cited = sources.filter((s) => s.cited).length;
    return (
        <section className="flex flex-col gap-2 rounded-lg border border-neutral-200 p-4 dark:border-neutral-800">
            <h2 className="text-sm font-bold uppercase tracking-wide">
                Sources <span className="font-normal normal-case text-neutral-500">({sources.length} retrieved, {cited} cited)</span>
            </h2>
            <ul className="flex flex-col gap-1">
                {sources.map((s) => {
                    const open = openId === s.sourceId;
                    return (
                        <li key={s.sourceId} id={`source-${s.sourceId}`} className={`rounded-md border p-2 ${open ? "border-blue-400" : "border-transparent"}`}>
                            <button type="button" onClick={() => onToggle(s.sourceId)} className="flex w-full items-baseline gap-2 text-left text-sm">
                                <span className="w-4 text-green-600">{s.cited ? "✔" : ""}</span>
                                <span className="font-mono text-xs text-neutral-500">{s.sourceId}</span>
                                <span className={s.cited ? "font-medium" : "text-neutral-500"}>
                                    {s.docTitle} <span className="text-neutral-500">{where(s)}</span>
                                </span>
                                <span className="ml-auto font-mono text-xs text-neutral-500">{s.score.toFixed(2)}</span>
                                <span className="text-xs text-blue-600">{open ? "hide" : "show text"}</span>
                            </button>
                            {open && (
                                <pre className="mt-2 whitespace-pre-wrap rounded bg-neutral-50 p-3 font-sans text-sm text-neutral-800 dark:bg-neutral-900 dark:text-neutral-200">
                                    {s.content}
                                </pre>
                            )}
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}
