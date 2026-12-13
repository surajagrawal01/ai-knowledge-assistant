// Retrieval metrics (08-evaluating-retrieval.md §3) and case loading. Pure: no API, no DB,
// so the offline tests check the maths on hand-made rankings.
import { readFileSync } from "node:fs";
import { z } from "zod";

// An expected chunk: by doc + section for policies/manual, by doc + question for the FAQ.
// Never by row id: ids are positions, sections are meaning.
const ExpectedSchema = z.union([
    z.object({ doc_id: z.string().min(1), section: z.string().min(1) }).strict(),
    z.object({ doc_id: z.string().min(1), question: z.string().min(1) }).strict(),
]);
export type Expected = z.infer<typeof ExpectedSchema>;

export const RetrievalCaseSchema = z.object({
    id: z.string().regex(/^KR\d{2}$/),
    type: z.enum(["direct", "paraphrase", "refund-vs-return", "table", "manual-faq", "out-of-scope"]),
    question: z.string().min(1),
    expected: z.array(ExpectedSchema),   // [] = out of scope: nothing may pass the threshold
});
export type RetrievalCase = z.infer<typeof RetrievalCaseSchema>;

export const CasesFileSchema = z.object({
    about: z.string(),
    passBar: z.object({ minPassed: z.number().int(), outOfScopeMustAllPass: z.boolean(), k: z.number().int().min(1) }),
    retrieval: z.array(RetrievalCaseSchema).min(1),
});
export type CasesFile = z.infer<typeof CasesFileSchema>;

export function loadCases(): CasesFile {
    const file = new URL("../knowledge-eval-cases.json", import.meta.url);
    const parsed = CasesFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const ids = parsed.retrieval.map((c) => c.id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) throw new Error(`duplicate case id ${dup}`);
    return parsed;
}

// The fields of a search result the metrics need.
export type RankedChunk = { docId: string; section: string | null; sectionTitle: string | null };

export function matches(expected: Expected, chunk: RankedChunk): boolean {
    if (chunk.docId !== expected.doc_id) return false;
    return "section" in expected ? chunk.section === expected.section : chunk.sectionTitle === expected.question;
}

// 1-based rank of the first chunk matching `expected`, or null if absent.
export function rankOf(expected: Expected, ranked: RankedChunk[]): number | null {
    const i = ranked.findIndex((c) => matches(expected, c));
    return i === -1 ? null : i + 1;
}

// hit@k: was AT LEAST ONE expected chunk in the top k? (1 or 0)
export function hitAtK(expected: Expected[], ranked: RankedChunk[], k: number): number {
    const top = ranked.slice(0, k);
    return expected.some((e) => rankOf(e, top) !== null) ? 1 : 0;
}

// recall@k: what FRACTION of the expected chunks were in the top k?
export function recallAtK(expected: Expected[], ranked: RankedChunk[], k: number): number {
    if (expected.length === 0) return 1;
    const top = ranked.slice(0, k);
    return expected.filter((e) => rankOf(e, top) !== null).length / expected.length;
}

// Reciprocal rank: 1 / rank of the FIRST expected chunk (rank 1 → 1, rank 2 → 0.5, absent → 0).
// Averaged over cases it's MRR: it rewards putting the right chunk first, not just somewhere.
export function reciprocalRank(expected: Expected[], ranked: RankedChunk[]): number {
    const ranks = expected.map((e) => rankOf(e, ranked)).filter((r): r is number => r !== null);
    return ranks.length === 0 ? 0 : 1 / Math.min(...ranks);
}

export const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

// A case PASSES when searchPolicies (topK + minScore applied) returned every expected chunk;
// an out-of-scope case passes when it returned nothing at all.
export function casePasses(c: RetrievalCase, returned: RankedChunk[]): boolean {
    return c.expected.length === 0 ? returned.length === 0 : recallAtK(c.expected, returned, returned.length) === 1;
}

// Where should the threshold go? (06-retrieval-tuning.md §4)
//   lowest score of a RIGHT chunk for in-scope questions  vs  highest score of ANY chunk for out-of-scope ones
export function calibrationGap(
    rows: { inScope: boolean; rightChunkScore: number | null; bestScore: number | null }[],
): { lowestRight: number | null; highestOutOfScope: number | null; gap: number | null; midpoint: number | null } {
    const right = rows.filter((r) => r.inScope && r.rightChunkScore !== null).map((r) => r.rightChunkScore!);
    const oos = rows.filter((r) => !r.inScope && r.bestScore !== null).map((r) => r.bestScore!);
    const lowestRight = right.length ? Math.min(...right) : null;
    const highestOutOfScope = oos.length ? Math.max(...oos) : null;
    if (lowestRight === null || highestOutOfScope === null) return { lowestRight, highestOutOfScope, gap: null, midpoint: null };
    return { lowestRight, highestOutOfScope, gap: lowestRight - highestOutOfScope, midpoint: (lowestRight + highestOutOfScope) / 2 };
}
