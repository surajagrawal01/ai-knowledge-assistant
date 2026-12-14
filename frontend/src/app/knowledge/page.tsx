// The page only talks HTTP to the backend (POST /api/knowledge/ask): no AI and no database here.
"use client";

import { useState } from "react";
import { AnswerText } from "@/components/knowledge/AnswerText";
import { SourcesPanel } from "@/components/knowledge/SourcesPanel";
import { apiPost } from "@/lib/api";
import { NOT_FOUND_MESSAGE, type AskResponse } from "@/lib/types";

type Status =
    | { state: "idle" }
    | { state: "loading" }
    | { state: "result"; result: Extract<AskResponse, { ok: true }> }
    | { state: "error"; message: string };

const EXAMPLES = [
    "Is a laptop with a dead battery covered after 8 months?",
    "Customer paid by COD, how do they get their refund?",
    "How long does delivery to Jaipur take?",
    "Do we sell refrigerators?",
];

const REFUSAL_NOTES = {
    threshold: "No policy text was close enough to the question, so the AI was not asked.",
    model: "Related policy text was found, but it doesn't answer this question.",
    ungrounded: "The AI's answer couldn't be tied to a policy source, so it was not shown.",
} as const;

function errorMessage(err: unknown): string {
    const text = err instanceof Error ? err.message : String(err);
    // apiPost puts the JSON body in the message: show the backend's first Zod message when there is one.
    const match = /"message":"([^"]+)"/.exec(text);
    return match?.[1] ?? text;
}

export default function KnowledgePage() {
    const [question, setQuestion] = useState("");
    const [status, setStatus] = useState<Status>({ state: "idle" });
    const [openId, setOpenId] = useState<string | null>(null);

    async function ask(q: string = question) {
        const text = q.trim();
        if (text.length < 3) return;
        setQuestion(text);
        setStatus({ state: "loading" });
        setOpenId(null);
        try {
            const res = await apiPost<AskResponse>("/api/knowledge/ask", { question: text });
            if (res.ok) setStatus({ state: "result", result: res });
            else setStatus({ state: "error", message: res.message });
        } catch (err) {
            setStatus({ state: "error", message: errorMessage(err) });
        }
    }

    function showSource(sourceId: string) {
        setOpenId(sourceId);
        // Wait for the panel to open, then bring it into view.
        requestAnimationFrame(() => document.getElementById(`source-${sourceId}`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
    }

    const result = status.state === "result" ? status.result : null;

    return (
        <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-6">
            <header>
                <h1 className="text-xl font-bold">ElectroNest · Policy Knowledge</h1>
                <p className="text-sm text-neutral-500">Answers come only from our policy documents, with the source of every claim.</p>
            </header>

            <form
                className="flex flex-col gap-2"
                onSubmit={(e) => {
                    e.preventDefault();
                    void ask();
                }}
            >
                <textarea
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            void ask();
                        }
                    }}
                    rows={2}
                    maxLength={500}
                    placeholder="Ask a policy question, e.g. Is liquid damage covered under warranty?"
                    className="rounded-md border border-neutral-300 p-3 text-sm dark:border-neutral-700 dark:bg-neutral-900"
                />
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="submit"
                        disabled={status.state === "loading" || question.trim().length < 3}
                        className="rounded-md bg-neutral-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40 dark:bg-white dark:text-neutral-900"
                    >
                        {status.state === "loading" ? "Asking…" : "Ask"}
                    </button>
                    {EXAMPLES.map((ex) => (
                        <button
                            key={ex}
                            type="button"
                            onClick={() => void ask(ex)}
                            disabled={status.state === "loading"}
                            className="rounded-full border border-neutral-300 px-3 py-1 text-xs text-neutral-600 hover:bg-neutral-100 disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-400 dark:hover:bg-neutral-900"
                        >
                            {ex}
                        </button>
                    ))}
                </div>
            </form>

            {status.state === "loading" && <p className="animate-pulse text-sm text-neutral-500">Searching the policies, then writing a cited answer (usually 2–5 s).</p>}
            {status.state === "error" && (
                <p className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">{status.message}</p>
            )}

            {result && (
                <>
                    <section className="flex flex-col gap-2 rounded-lg border border-neutral-200 p-4 dark:border-neutral-800">
                        <h2 className="text-sm font-bold uppercase tracking-wide">Answer</h2>
                        {result.found && result.answer ? (
                            <AnswerText answer={result.answer} citations={result.citations} onSelect={showSource} />
                        ) : (
                            <>
                                <p className="font-medium">{NOT_FOUND_MESSAGE}</p>
                                {result.stats.refusedBy && <p className="text-xs text-neutral-500">{REFUSAL_NOTES[result.stats.refusedBy]} Check with a team lead if you need this.</p>}
                            </>
                        )}
                        <p className="text-xs text-neutral-400">
                            {result.stats.llmCalls} AI call{result.stats.llmCalls === 1 ? "" : "s"} · {result.stats.inputTokens + result.stats.outputTokens} tokens · {(result.stats.totalMs / 1000).toFixed(1)} s
                        </p>
                    </section>

                    {result.sources.length > 0 && (
                        <SourcesPanel sources={result.sources} openId={openId} onToggle={(id) => setOpenId(openId === id ? null : id)} />
                    )}
                </>
            )}
        </main>
    );
}
