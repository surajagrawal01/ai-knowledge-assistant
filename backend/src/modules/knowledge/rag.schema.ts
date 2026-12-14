// Three boundaries, three schemas (05-structured-answers-with-zod.md §5):
//   request body   → AskRequestSchema        (route: 400 if it fails)
//   model output   → RagAnswerSchema         (core/structured-output: retry once with the error)
//   API response   → AskResponse             (built by code, never by the model)
import { z } from "zod";

export const MIN_QUESTION_CHARS = 3;
export const MAX_QUESTION_CHARS = 500;   // same cap as searchPolicies' query: the question IS the query

// How many retrieved chunks may reach the prompt. searchPolicies already returns at most topK = 5,
// all above minScore; this cap only matters when a caller passes more (the injection eval adds one).
export const MAX_SOURCES = 6;

// The one refusal phrase The API sends answer: null and the UI
// shows this text, so staff always see the same words, and tests can check for one string.
export const NOT_FOUND_MESSAGE = "I couldn't find this in our policies.";

// "S1", "S2", …: per-request source ids. Not database ids.
export const SOURCE_ID_PATTERN = /^S\d{1,2}$/;

// ── ① the request ─────────────────────────────────────────────────────────────────────────

export const AskRequestSchema = z.object({
    question: z.string().trim()
        .min(MIN_QUESTION_CHARS, `question must be at least ${MIN_QUESTION_CHARS} characters`)
        .max(MAX_QUESTION_CHARS, `question must be at most ${MAX_QUESTION_CHARS} characters`),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;

// ── ② what the MODEL returns ──────────────────────────────────────────────────────────────
// Kept tiny on purpose: the model decides found / writes the answer / picks source ids.
// Everything it could get wrong by retyping (doc titles, pages, sections) is added by code.
export const RagAnswerSchema = z.object({
    found: z.boolean()
        .describe("true if the sources answer the question, fully or partly. false if they don't contain the answer."),
    answer: z.string().nullable()
        .describe("2–5 sentences for a support agent, with a [S1]-style marker after each claim. null when found is false."),
    citations: z.array(z.string().regex(SOURCE_ID_PATTERN))
        .describe('ids of the sources the answer used, e.g. ["S1", "S3"]. Empty when found is false.'),
});
export type RagAnswer = z.infer<typeof RagAnswerSchema>;

// ── ③ what the API returns ────────────────────────────────────────────────────────────────

// A citation the UI can print: "Warranty Policy, p.2, §3.1 (Coverage Period…)".
// Every field comes from the stored chunk's metadata, looked up by sourceId.
export const CitationSchema = z.object({
    sourceId: z.string(),               // "S1": matches the [S1] marker in `answer`
    chunkId: z.string(),                // "warranty-policy#002": stable across re-ingests
    docTitle: z.string(),
    page: z.number().int().nullable(),  // null for the FAQ
    section: z.string().nullable(),     // "3.1", no §; null for the FAQ
    sectionTitle: z.string().nullable(),
    label: z.string(),                  // formatCitation(): the text the UI shows
});
export type Citation = z.infer<typeof CitationSchema>;

// Every chunk that was SENT to the model, cited or not: the RAG version of Mini 1's tool trace.
export const RagSourceSchema = z.object({
    sourceId: z.string(),
    chunkId: z.string(),
    docId: z.string(),
    docTitle: z.string(),
    page: z.number().int().nullable(),
    section: z.string().nullable(),
    sectionTitle: z.string().nullable(),
    content: z.string(),
    score: z.number(),
    cited: z.boolean(),
});
export type RagSource = z.infer<typeof RagSourceSchema>;

// Who said "no": the threshold in code (no LLM call), the model, or code after the model
// claimed found:true twice without a valid citation.
export type RefusedBy = "threshold" | "model" | "ungrounded";

export type AskStats = {
    refusedBy: RefusedBy | null;       // null when found is true
    llmCalls: number;                  // 0 when the threshold refused
    inputTokens: number;
    outputTokens: number;
    droppedCitations: string[];        // ids the model cited that were never sent (invented)
    searchMs: number;
    generateMs: number;
    totalMs: number;
};

// Success. found:false always has answer null and both lists empty-or-uncited (checked in tests).
export type AskAnswer = {
    ok: true;
    found: boolean;
    answer: string | null;             // [S1] markers kept: the UI turns them into links
    citations: Citation[];             // in order of first use in the answer
    sources: RagSource[];              // best score first; [] when the threshold refused
    stats: AskStats;
};

// "Couldn't do it" is data, not an HTTP error (PROJECT-RULES rule 33), same as searchPolicies.
//   INVALID_INPUT  question blank / too short / too long (non-HTTP callers; the route answers 400 first)
//   SEARCH_FAILED  embedding API or database unreachable (from searchPolicies)
//   ANSWER_FAILED  Gemini unreachable, or its output still invalid after the retry
export type AskFailure = { ok: false; code: "INVALID_INPUT" | "SEARCH_FAILED" | "ANSWER_FAILED"; message: string };

export type AskResponse = AskAnswer | AskFailure;
