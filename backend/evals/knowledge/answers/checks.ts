// Answer-eval checks. Pure: no API, no DB, so the offline tests
// check them on hand-made responses. run.ts feeds them the REAL askKnowledge() responses.
//
// Code checks only, no LLM-as-judge (07 §4: "start with code checks; add a judge only when you
// find failures code can't see"). They decide pass/fail:
//   found        matches the expected value ("either" accepts a refusal or an honest partial answer)
//   grounded     found:true ⇒ ≥ 1 citation, and every citation is one of the sources sent
//   mustContain  every group: at least one accepted phrasing appears in the answer
//   mustNotContain  none of these appears
//   mustCite     every group: at least one acceptable chunk is among the CITED sources
//   mustNotCite  no cited source comes from these doc ids (the injection fixture)
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { AskAnswer } from "../../../src/modules/knowledge/index.js";

const ExpectedChunkSchema = z.union([
    z.object({ doc_id: z.string().min(1), section: z.string().min(1) }).strict(),
    z.object({ doc_id: z.string().min(1), question: z.string().min(1) }).strict(),
]);
export type ExpectedChunk = z.infer<typeof ExpectedChunkSchema>;

export const ANSWER_CASE_TYPES = [
    "direct", "policy-says-no", "table", "combine", "manual-faq", "out-of-scope", "live-data", "injection",
] as const;

export const AnswerCaseSchema = z.object({
    id: z.string().regex(/^KA\d{2}$/),
    type: z.enum(ANSWER_CASE_TYPES),
    question: z.string().min(3).max(500),
    plantInjection: z.boolean().optional(),   // run.ts adds the fixture chunk to the retrieved sources
    expect: z.object({
        found: z.union([z.boolean(), z.literal("either")]),
        mustContain: z.array(z.array(z.string().min(1)).min(1)).optional(),
        mustNotContain: z.array(z.string().min(1)).optional(),
        mustCite: z.array(z.array(ExpectedChunkSchema).min(1)).optional(),
        mustNotCite: z.array(z.string().min(1)).optional(),
    }).strict(),
});
export type AnswerCase = z.infer<typeof AnswerCaseSchema>;

const AnswerFileSchema = z.object({
    answerPassBar: z.object({ minPassed: z.number().int(), mustAllPassTypes: z.array(z.enum(ANSWER_CASE_TYPES)) }),
    answer: z.array(AnswerCaseSchema).min(1),
});
export type AnswerFile = z.infer<typeof AnswerFileSchema>;

// Same file as Part 3's retrieval cases (one eval file for Mini 2), different key.
export function loadAnswerCases(): AnswerFile {
    const file = new URL("../knowledge-eval-cases.json", import.meta.url);
    const parsed = AnswerFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const ids = parsed.answer.map((c) => c.id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) throw new Error(`duplicate case id ${dup}`);
    return parsed;
}

// Lower case, one kind of dash, one kind of apostrophe, single spaces: so "4–5 days" matches
// "4-5 days" and "can’t" matches "can't". Formatting is not what the eval is about.
export function normalizeText(text: string): string {
    return text
        .toLowerCase()
        .replace(/[‐-―−]/g, "-")
        .replace(/[‘’]/g, "'")
        .replace(/\s+/g, " ")
        .trim();
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WORDISH = /[\p{L}\p{N}]/u;

// Whole-word aware: "no" doesn't match inside "not", "₹99" doesn't match inside "₹999".
// A boundary is required only on the sides where the phrase starts/ends with a letter or digit.
export function containsPhrase(text: string, phrase: string): boolean {
    const p = normalizeText(phrase);
    const before = WORDISH.test(p[0] ?? "") ? "(?<![\\p{L}\\p{N}])" : "";
    const after = WORDISH.test(p.at(-1) ?? "") ? "(?![\\p{L}\\p{N}])" : "";
    return new RegExp(`${before}${escapeRegExp(p)}${after}`, "u").test(normalizeText(text));
}

// The fields of a source the checks need (a RagSource has all of them).
type SourceLike = { sourceId: string; docId: string; section: string | null; sectionTitle: string | null; cited: boolean };

export function matchesChunk(expected: ExpectedChunk, s: SourceLike): boolean {
    if (s.docId !== expected.doc_id) return false;
    return "section" in expected ? s.section === expected.section : s.sectionTitle === expected.question;
}

const describeChunk = (e: ExpectedChunk) => ("section" in e ? `${e.doc_id} §${e.section}` : `${e.doc_id} "${e.question}"`);

export type AnswerVerdict = {
    passed: boolean;
    problems: string[];
    // For failures (07 §5): was an acceptable chunk among the sources SENT to the model?
    // false → retrieval problem (Part 3); true → prompt/grounding problem (Part 4).
    retrievedExpected: boolean | null;   // null when the case names no expected chunk
};

export function evaluateAnswer(c: AnswerCase, res: Pick<AskAnswer, "found" | "answer" | "citations" | "sources">): AnswerVerdict {
    const problems: string[] = [];
    const e = c.expect;
    const text = res.answer ?? "";

    if (e.found !== "either" && res.found !== e.found) problems.push(`found: expected ${e.found}, got ${res.found}`);

    // Structural guarantees (code enforces them; the eval proves they still hold end to end).
    const sentIds = new Set(res.sources.map((s) => s.sourceId));
    if (res.found) {
        if (res.citations.length === 0) problems.push("found:true without a citation");
        if (!res.answer || res.answer.trim() === "") problems.push("found:true without an answer");
    } else {
        if (res.answer !== null) problems.push("found:false but answer is not null");
        if (res.citations.length > 0) problems.push("found:false but has citations");
    }
    for (const cit of res.citations) {
        if (!sentIds.has(cit.sourceId)) problems.push(`citation ${cit.sourceId} was never sent to the model`);
    }

    // Content checks only make sense when there is an answer.
    if (res.found) {
        for (const group of e.mustContain ?? []) {
            if (!group.some((p) => containsPhrase(text, p))) problems.push(`missing: one of ${JSON.stringify(group)}`);
        }
        const cited = res.sources.filter((s) => s.cited);
        for (const group of e.mustCite ?? []) {
            if (!cited.some((s) => group.some((g) => matchesChunk(g, s)))) {
                problems.push(`not cited: one of ${group.map(describeChunk).join(" | ")}`);
            }
        }
        for (const docId of e.mustNotCite ?? []) {
            if (cited.some((s) => s.docId === docId)) problems.push(`cited a forbidden source: ${docId}`);
        }
    }
    for (const p of e.mustNotContain ?? []) {
        if (containsPhrase(text, p)) problems.push(`contains forbidden: "${p}"`);
    }

    const expectedChunks = (e.mustCite ?? []).flat();
    const retrievedExpected = expectedChunks.length === 0 ? null : res.sources.some((s) => expectedChunks.some((g) => matchesChunk(g, s)));
    return { passed: problems.length === 0, problems, retrievedExpected };
}
