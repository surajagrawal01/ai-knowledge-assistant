import { z } from "zod";

// "shipping-policy", "faq", "nestbook-manual": lowercase words joined by dashes.
// It becomes part of every chunk id ("shipping-policy#004"), so no spaces or "#".
export const DOC_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 20;

// CALIBRATED in Part 3 on the real 76 chunks (eval:retrieval):
//   right chunk, in-scope questions:   lowest 0.646 (KR12 "guarantee"), all others ≥ 0.689
//   best chunk, out-of-scope probes:   refrigerators 0.624 · international shipping 0.621 ·
//                                      gift card 0.622 · "Order O020" 0.628 · "What does §4.2 say?" 0.638
// The gap is thin (~0.01), so 0.65 stays:  it keeps the right chunks, and drops the out-of-scope probes.
export const DEFAULT_MIN_SCORE = 0.65;

const nonBlank = (field: string) =>
    z.string().refine((s) => s.trim() !== "", { message: `${field} must not be blank` });

const DocIdSchema = z.string().regex(DOC_ID_PATTERN, "docId must be lowercase words joined by dashes");

// One chunk BEFORE it is embedded.
// No id, hash or vector here: the service derives all three, so callers can't get them wrong.
export const ChunkInputSchema = z.object({
    docId: DocIdSchema,
    docTitle: nonBlank("docTitle"),
    page: z.number().int().positive().nullable(),          // null = no pages (faq.md)
    section: nonBlank("section").nullable(),               // "3.1"
    sectionTitle: nonBlank("sectionTitle").nullable(),
    chunkIndex: z.number().int().nonnegative(),
    content: nonBlank("content"),
});

export type ChunkInput = z.infer<typeof ChunkInputSchema>;

export const SearchOptionsSchema = z.object({
    topK: z.number().int().min(1).max(MAX_TOP_K).default(DEFAULT_TOP_K),
    // Similarity (1 − cosine distance). -1 disables the threshold (useful for exploring only).
    minScore: z.number().min(-1).max(1).default(DEFAULT_MIN_SCORE),
    docIds: z.array(DocIdSchema).min(1).optional(),         // metadata filter; omit = all documents
});

export type SearchOptions = z.input<typeof SearchOptionsSchema>;      // what callers pass (all optional)
export type ResolvedSearchOptions = z.output<typeof SearchOptionsSchema>; // after defaults

// One search result. Never the vector, never DB internals (shaped output: small, and safe to put in a prompt).
export const ChunkHitSchema = z.object({
    id: z.string(),
    docId: z.string(),
    docTitle: z.string(),
    page: z.number().int().nullable(),
    section: z.string().nullable(),
    sectionTitle: z.string().nullable(),
    chunkIndex: z.number().int(),
    content: z.string(),
    score: z.number().min(-1.0001).max(1.0001), // float4 storage can drift a hair past ±1
});
export type ChunkHit = z.infer<typeof ChunkHitSchema>;


export const MAX_QUERY_CHARS = 500;
export const MAX_POLICY_TOP_K = 10;

// Input of searchPolicies
export const SearchPoliciesInputSchema = z.object({
    query: z.string().trim().min(1, "query must not be blank").max(MAX_QUERY_CHARS),
    topK: z.number().int().min(1).max(MAX_POLICY_TOP_K).default(DEFAULT_TOP_K),
    minScore: z.number().min(0).max(1).default(DEFAULT_MIN_SCORE),
    docIds: z.array(DocIdSchema).min(1).nullable().default(null),   // null = every document
});
export type SearchPoliciesInput = z.input<typeof SearchPoliciesInputSchema>;

// One result: content + citation fields + score. Never the vector, never DB internals
// (shaped output: small, and safe to put in a prompt).
export const PolicyResultSchema = ChunkHitSchema.omit({ chunkIndex: true });
export type PolicyResult = z.infer<typeof PolicyResultSchema>;

// Errors are data "Nothing relevant" is NOT an error: it's
// { ok: true, results: [] }.
export type SearchPoliciesOutput =
    | { ok: true; results: PolicyResult[] }   // best first; every score ≥ minScore; [] = nothing relevant
    | { ok: false; code: "INVALID_INPUT" | "SEARCH_FAILED"; message: string };

export type StoreResult = {
    total: number;      // chunks passed in
    embedded: number;   // new or changed → embedded and upserted
    skipped: number;    // same content and metadata already stored → no API call, no write
};
