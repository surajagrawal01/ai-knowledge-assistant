// Zod schemas + inferred types for the knowledge module (Mini 2).
// It owns the shapes that go INTO document_chunks and come OUT of a similarity search.
import { z } from "zod";

// "shipping-policy", "faq", "nestbook-manual": lowercase words joined by dashes.
// It becomes part of every chunk id ("shipping-policy#004")
export const DOC_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const DEFAULT_TOP_K = 5;
export const MAX_TOP_K = 20;

// Part 1's real eval: in-scope questions' best match ≥ 0.72, the refrigerator question 0.61.
// 0.65 sits in that gap. It is a tuning knob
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

// One search result, the similarity result builds
// "Warranty Policy, p.2, §3.1" from docTitle + page + section, and cites by id.
// Rows from raw SQL are validated with it too: raw SQL has no types, so check at the boundary.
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

export type StoreResult = {
    total: number;      // chunks passed in
    embedded: number;   // new or changed → embedded and upserted
    skipped: number;    // same content and metadata already stored → no API call, no write
};
