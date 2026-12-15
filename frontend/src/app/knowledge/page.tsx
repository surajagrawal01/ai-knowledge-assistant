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
        <main className="tool-page knowledge-page">
            <header className="page-intro">
                <div className="eyebrow">Policy and product help</div>
                <h1>Policy knowledge</h1>
                <p>Ask naturally. Get an answer grounded in our support documents.</p>
            </header>

            <form
                className="question-composer"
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
                    placeholder="Ask anything about a policy, product, order, or support process…"
                    aria-label="Your policy question"
                    className="chat-textarea"
                />
                <div className="composer-bottom">
                    <span className="composer-hint">↵ to send <span>·</span> Shift + ↵ for a new line</span>
                    <button
                        type="submit"
                        disabled={status.state === "loading" || question.trim().length < 3}
                        className="send-button"
                    >
                        {status.state === "loading" ? "Searching…" : "Ask"}
                    </button>
                </div>
            </form>

            {status.state === "idle" && (
                <section className="suggested-questions" aria-label="Suggested questions">
                    <span className="suggestion-label">Try one of these</span>
                    <div className="suggestion-chips">
                        {EXAMPLES.map((ex) => (
                            <button
                                key={ex}
                                type="button"
                                onClick={() => void ask(ex)}
                                className="suggestion-chip"
                            >
                                {ex}
                            </button>
                        ))}
                    </div>
                </section>
            )}

            {status.state === "loading" && <p className="loading-note"><span className="loading-spinner" /> Searching the knowledge base for a reliable answer…</p>}
            {status.state === "error" && (
                <p role="alert" className="error-note">{status.message}</p>
            )}

            {result && (
                <>
                    <section className="answer-card">
                        <div className="answer-heading">
                            <div>
                                <span className="answer-label">Answer</span>
                                <span className="answer-grounded">Grounded in support documents</span>
                            </div>
                        </div>
                        {result.found && result.answer ? (
                            <AnswerText answer={result.answer} citations={result.citations} onSelect={showSource} />
                        ) : (
                            <>
                                <p className="answer-not-found">{NOT_FOUND_MESSAGE}</p>
                                {result.stats.refusedBy && <p className="answer-refusal">{REFUSAL_NOTES[result.stats.refusedBy]} Check with a team lead if you need this.</p>}
                            </>
                        )}
                        <p className="answer-stats">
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
