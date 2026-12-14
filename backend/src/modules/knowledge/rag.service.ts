//   askKnowledge(question)
//     ① validate the question                         (Zod; bad → INVALID_INPUT, nothing called)
//     ② searchPolicies({ query })                     (Part 3: top 5, score ≥ 0.65)
//        0 results → found:false, refusedBy "threshold", NO LLM call      ← "I don't know" layer 1, in code
//     ③ prepareSources: best first, dedupe, cap, label S1…Sn
//     ④ generateStructured(RAG_SYSTEM_PROMPT, sources + question, RagAnswerSchema)   (Step 1 helper)
//        invalid JSON / schema → it retries once with the error; still bad → ANSWER_FAILED
//     ⑤ checkAnswer: drop invented ids, found:false ⇒ clear, found:true ⇒ ≥ 1 real citation
//        no real citation → ONE grounding retry → still none → found:false, refusedBy "ungrounded"
//     ⑥ build the response: citations[] and sources[] from chunk METADATA, never from the model
//
// The prompt guides; this file guarantees (02 §2: "the prompt guides, code guarantees").
import { createHash } from "node:crypto";
import { generateStructured } from "../../core/structured-output.js";
import type { PolicyResult } from "./knowledge.schema.js";
import { formatCitation, searchPolicies } from "./knowledge.service.js";
import { buildRagUserMessage, groundingRetryFeedback, RAG_SYSTEM_PROMPT, type PromptSource } from "./rag.prompt.js";
import {
    AskRequestSchema,
    MAX_SOURCES,
    RagAnswerSchema,
    type AskAnswer,
    type AskResponse,
    type AskStats,
    type Citation,
    type RagAnswer,
    type RagSource,
    type RefusedBy,
} from "./rag.schema.js";

// 1 call + 1 retry for broken JSON / schema (Step 1's rule), then at most 1 grounding retry.
// So one question costs at most 3 generation calls, never more (rule 21: every loop has a limit).
const MAX_SCHEMA_ATTEMPTS = 2;

// One source as the service keeps it: what the prompt shows + what the response needs.
export type SourceEntry = PromptSource & { chunkId: string; docId: string; score: number };

// ③ Search results → numbered sources. Pure, so it is tested without any API.
// - best score first (searchPolicies already sorts; callers that add sources may not)
// - identical text only once: repeated text wastes tokens and can bias the answer (02 §4)
// - at most MAX_SOURCES
// - S1…Sn are per request: "S1" means "the first source IN THIS PROMPT", nothing more
export function prepareSources(results: PolicyResult[], max: number = MAX_SOURCES): SourceEntry[] {
    const seen = new Set<string>();
    const kept: PolicyResult[] = [];
    for (const r of [...results].sort((a, b) => b.score - a.score)) {
        const hash = createHash("sha256").update(r.content.trim(), "utf8").digest("hex");
        if (seen.has(hash)) continue;
        seen.add(hash);
        kept.push(r);
        if (kept.length === max) break;
    }
    return kept.map((r, i) => ({
        sourceId: `S${i + 1}`,
        chunkId: r.id,
        docId: r.docId,
        docTitle: r.docTitle,
        page: r.page,
        section: r.section,
        sectionTitle: r.sectionTitle,
        content: r.content,
        score: r.score,
    }));
}

// [S1], [S1, S3], [S1][S2] → ["S1", "S3", "S2"] in order of first appearance.
const MARKER_GROUP = /\[\s*(S\d+(?:\s*[,;]\s*S\d+)*)\s*\]/g;

export function extractMarkers(answer: string): string[] {
    const ids: string[] = [];
    for (const match of answer.matchAll(MARKER_GROUP)) {
        for (const id of match[1]!.split(/[,;]/).map((s) => s.trim())) {
            if (!ids.includes(id)) ids.push(id);
        }
    }
    return ids;
}

// Removes ids that are not in `keep` from the marker groups. A run of adjacent groups
// ("[S7][S1]") is handled as one unit, so dropping S7 leaves " [S1]", not "[S1]" glued to the
// word before it; a run left with no id disappears with its space ("covered [S7]." → "covered.").
const MARKER_RUN = /(\s?)((?:\[\s*S\d+(?:\s*[,;]\s*S\d+)*\s*\])+)/g;
const ONE_GROUP = /\[\s*(S\d+(?:\s*[,;]\s*S\d+)*)\s*\]/g;

export function stripMarkers(answer: string, keep: ReadonlySet<string>): string {
    return answer
        .replace(MARKER_RUN, (_whole, space: string, run: string) => {
            const groups = [...run.matchAll(ONE_GROUP)]
                .map((m) => m[1]!.split(/[,;]/).map((id) => id.trim()).filter((id) => keep.has(id)))
                .filter((ids) => ids.length > 0)
                .map((ids) => `[${ids.join(", ")}]`);
            return groups.length === 0 ? "" : `${space}${groups.join("")}`;
        })
        .trim();
}

export type CheckedAnswer = {
    found: boolean;
    answer: string | null;
    cited: string[];         // real source ids, in order of first use
    dropped: string[];       // ids the model used that were never sent
    needsRetry: boolean;     // found:true but nothing real to point at
};

// ⑤ The citation + consistency check (03-citations.md §4). Pure.
// Code checks citations are REAL; evals check they are RIGHT.
export function checkAnswer(raw: RagAnswer, validIds: readonly string[]): CheckedAnswer {
    if (!raw.found) {
        // found:false wins over anything else the model wrote: no answer, no citations.
        return { found: false, answer: null, cited: [], dropped: [], needsRetry: false };
    }
    const text = raw.answer?.trim() ?? "";
    // The list and the [S1] markers in the text should agree. Take both, so neither can hide an id.
    const used = [...extractMarkers(text), ...raw.citations].filter((id, i, all) => all.indexOf(id) === i);
    const valid = new Set(validIds);
    const cited = used.filter((id) => valid.has(id));
    const dropped = used.filter((id) => !valid.has(id));
    const answer = stripMarkers(text, new Set(cited));
    if (answer === "" || cited.length === 0) {
        return { found: true, answer: null, cited: [], dropped, needsRetry: true };
    }
    return { found: true, answer, cited, dropped, needsRetry: false };
}

function toCitation(s: SourceEntry): Citation {
    return {
        sourceId: s.sourceId,
        chunkId: s.chunkId,
        docTitle: s.docTitle,
        page: s.page,
        section: s.section,
        sectionTitle: s.sectionTitle,
        label: formatCitation(s),
    };
}

function toRagSource(s: SourceEntry, cited: ReadonlySet<string>): RagSource {
    return {
        sourceId: s.sourceId,
        chunkId: s.chunkId,
        docId: s.docId,
        docTitle: s.docTitle,
        page: s.page,
        section: s.section,
        sectionTitle: s.sectionTitle,
        content: s.content,
        score: s.score,
        cited: cited.has(s.sourceId),
    };
}

type LogLine = {
    module: "knowledge.ask";
    ok: boolean;
    code?: string;
    found?: boolean;
    refusedBy?: RefusedBy | null;
    sources: number;
    cited: number;
    dropped: string[];
    llmCalls: number;
    tokens: number;
    ms: number;
    chars: number;   // question length only: never log the question text (rule 44)
};

function log(line: LogLine): void {
    console.log(JSON.stringify(line));
}

const ANSWER_FAILED_MESSAGE = "The AI couldn't produce a valid answer right now. Try again later.";

// ④–⑥ Answer a question from GIVEN search results. askKnowledge() calls it with searchPolicies'
// results; the injection eval calls it with those results plus a planted chunk.
// Never throws for AI failures (returns ANSWER_FAILED); bugs still throw (→ 500 in the route).
export async function answerFromSources(question: string, results: PolicyResult[], searchMs = 0): Promise<AskResponse> {
    const started = Date.now();
    const stats: AskStats = {
        refusedBy: null, llmCalls: 0, inputTokens: 0, outputTokens: 0, droppedCitations: [],
        searchMs, generateMs: 0, totalMs: 0,
    };
    const finish = (response: AskResponse, sourceCount: number): AskResponse => {
        stats.generateMs = Date.now() - started;
        stats.totalMs = searchMs + stats.generateMs;
        log({
            module: "knowledge.ask",
            ok: response.ok,
            ...(response.ok ? { found: response.found, refusedBy: stats.refusedBy } : { code: response.code }),
            sources: sourceCount,
            cited: response.ok ? response.citations.length : 0,
            dropped: stats.droppedCitations,
            llmCalls: stats.llmCalls,
            tokens: stats.inputTokens + stats.outputTokens,
            ms: stats.totalMs,
            chars: question.length,
        });
        return response;
    };

    const sources = prepareSources(results);
    const notFound = (refusedBy: RefusedBy, sent: SourceEntry[]): AskAnswer => {
        stats.refusedBy = refusedBy;
        return { ok: true, found: false, answer: null, citations: [], sources: sent.map((s) => toRagSource(s, new Set())), stats };
    };

    // Layer 1 of "I don't know" (04 §3): nothing passed the threshold → the model is never called,
    // so it can't "helpfully" answer from memory. Cheaper, faster, and testable.
    if (sources.length === 0) return finish(notFound("threshold", []), 0);

    const ids = sources.map((s) => s.sourceId);
    const userMessage = buildRagUserMessage(sources, question);

    const generate = async (input: string, maxAttempts: number) => {
        const result = await generateStructured({ schema: RagAnswerSchema, system: RAG_SYSTEM_PROMPT, input, maxAttempts });
        stats.llmCalls += result.attempts;
        stats.inputTokens += result.usage.inputTokens;
        stats.outputTokens += result.usage.outputTokens;
        return result;
    };

    let result = await generate(userMessage, MAX_SCHEMA_ATTEMPTS);
    if (!result.ok) {
        // "api": Gemini down / rate-limited (core/llm.ts already retried with backoff).
        // "not_json" / "schema": still broken after the retry with feedback.
        console.error(`[knowledge] ask: generation failed (${result.reason}) after ${result.attempts} attempt(s)`);
        return finish({ ok: false, code: "ANSWER_FAILED", message: ANSWER_FAILED_MESSAGE }, sources.length);
    }

    let checked = checkAnswer(result.data, ids);
    stats.droppedCitations.push(...checked.dropped);

    if (checked.needsRetry) {
        // found:true with no real citation is not grounded. One retry that says exactly what was wrong.
        result = await generate(userMessage + groundingRetryFeedback(ids), 1);
        if (!result.ok) {
            console.error(`[knowledge] ask: grounding retry failed (${result.reason})`);
            return finish({ ok: false, code: "ANSWER_FAILED", message: ANSWER_FAILED_MESSAGE }, sources.length);
        }
        checked = checkAnswer(result.data, ids);
        stats.droppedCitations.push(...checked.dropped.filter((id) => !stats.droppedCitations.includes(id)));
        if (checked.needsRetry) return finish(notFound("ungrounded", sources), sources.length);
    }

    if (stats.droppedCitations.length > 0) {
        console.warn(`[knowledge] ask: dropped invented citation(s) ${stats.droppedCitations.join(", ")} (sent: ${ids.join(", ")})`);
    }

    // Layer 2 of "I don't know": related chunks were found, but the model says they don't answer it.
    if (!checked.found) return finish(notFound("model", sources), sources.length);

    const cited = new Set(checked.cited);
    const byId = new Map(sources.map((s) => [s.sourceId, s]));
    return finish({
        ok: true,
        found: true,
        answer: checked.answer,
        citations: checked.cited.map((id) => toCitation(byId.get(id)!)),
        sources: sources.map((s) => toRagSource(s, cited)),
        stats,
    }, sources.length);
}

// The whole of Part 4 for one question. Called by POST /api/knowledge/ask, scripts and evals.
export async function askKnowledge(question: string): Promise<AskResponse> {
    const parsed = AskRequestSchema.safeParse({ question });
    if (!parsed.success) {
        // The route already returns 400 for this; this guards non-HTTP callers (scripts, Mini 3).
        return { ok: false, code: "INVALID_INPUT", message: parsed.error.issues.map((i) => i.message).join("; ") };
    }

    const searchStarted = Date.now();
    const search = await searchPolicies({ query: parsed.data.question });
    const searchMs = Date.now() - searchStarted;
    if (!search.ok) {
        // INVALID_INPUT can't happen here (same 500-char cap, already trimmed), but if the two schemas
        // ever drift apart we'd rather say "search failed" than pretend nothing was found.
        return { ok: false, code: "SEARCH_FAILED", message: search.message };
    }
    return answerFromSources(parsed.data.question, search.results, searchMs);
}
