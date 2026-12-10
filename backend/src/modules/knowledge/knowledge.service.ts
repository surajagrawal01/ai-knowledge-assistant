// Part 2 glue: embed() from Part 1 + the chunk store. Plain TypeScript, no Express.
//
//   storeChunks(chunks)        validate → hash → skip unchanged → embed (RETRIEVAL_DOCUMENT) → upsert
//   searchKnowledge(question)  embed (RETRIEVAL_QUERY) → ORDER BY embedding <=> q LIMIT k, above minScore
//
// Part 3 builds on these: its ingest produces ChunkInput[] from PDFs and calls storeChunks;
// its searchPolicies() wraps searchKnowledge with tuned topK / minScore.
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { embed, LlmApiError } from "../../core/llm.js";
import { deleteDocChunks, getStoredChunks, searchByVector, upsertChunks, type StoredChunk, type StoredChunkInfo } from "./chunk-store.js";
import {
    ChunkInputSchema,
    SearchOptionsSchema,
    SearchPoliciesInputSchema,
    type ChunkHit,
    type ChunkInput,
    type PolicyResult,
    type SearchOptions,
    type SearchPoliciesInput,
    type SearchPoliciesOutput,
    type StoreResult,
} from "./knowledge.schema.js";

// "shipping-policy#004": stable, readable, and the same on every re-ingest.
// Part 4 cites chunks by this id, so it must not change when nothing changed.
export function chunkId(docId: string, chunkIndex: number): string {
    return `${docId}#${String(chunkIndex).padStart(3, "0")}`;
}

// Hash of exactly what gets embedded. Same text → same hash → no new embed call (no cost).
export function contentHash(content: string): string {
    return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

function sameMetadata(stored: StoredChunkInfo, input: ChunkInput, id: string): boolean {
    return (
        stored.id === id &&
        stored.docTitle === input.docTitle &&
        stored.page === input.page &&
        stored.section === input.section &&
        stored.sectionTitle === input.sectionTitle
    );
}

const key = (docId: string, chunkIndex: number) => `${docId}\u0000${chunkIndex}`;

// Embeds and stores chunks. Re-runnable: a chunk whose content AND metadata are already stored
// is skipped (no embed call, no write). A changed title re-embeds too: simpler than a
// metadata-only update path, and it costs a fraction of a cent.
// Does NOT delete chunks that disappeared from a document: that's Part 3's re-ingest job.
export async function storeChunks(inputs: ChunkInput[]): Promise<StoreResult> {
    const chunks = z.array(ChunkInputSchema).parse(inputs);   // validate at the boundary (rule 17)

    const seen = new Set<string>();
    for (const c of chunks) {
        const k = key(c.docId, c.chunkIndex);
        if (seen.has(k)) throw new Error(`storeChunks: duplicate chunk ${chunkId(c.docId, c.chunkIndex)} in one call`);
        seen.add(k);
    }

    const docIds = [...new Set(chunks.map((c) => c.docId))];
    const stored = new Map((await getStoredChunks(docIds)).map((s) => [key(s.docId, s.chunkIndex), s]));

    const toEmbed = chunks
        .map((c) => ({ ...c, id: chunkId(c.docId, c.chunkIndex), contentHash: contentHash(c.content) }))
        .filter((c) => {
            const old = stored.get(key(c.docId, c.chunkIndex));
            return !(old && old.contentHash === c.contentHash && sameMetadata(old, c, c.id));
        });

    if (toEmbed.length > 0) {
        // RETRIEVAL_DOCUMENT: these are the answers being stored (contract item 2).
        const vectors = await embed(toEmbed.map((c) => c.content), { taskType: "RETRIEVAL_DOCUMENT" });
        const rows: StoredChunk[] = toEmbed.map((c, i) => ({ ...c, embedding: vectors[i]! }));
        await upsertChunks(rows);
    }

    const result: StoreResult = { total: chunks.length, embedded: toEmbed.length, skipped: chunks.length - toEmbed.length };
    console.log(`[knowledge] store total=${result.total} embedded=${result.embedded} skipped=${result.skipped}`);
    return result;
}

// Nearest chunks to a question, best first. [] means "nothing close enough":
// Part 4 turns that into "I couldn't find this" (rule 20), never a guess.
export async function searchKnowledge(question: string, options: SearchOptions = {}): Promise<ChunkHit[]> {
    if (question.trim() === "") throw new Error("searchKnowledge: question must not be blank");
    const resolved = SearchOptionsSchema.parse(options);
    // RETRIEVAL_QUERY: same model and dimension as the stored chunks, query-side task type (contract item 3).
    const [queryVector] = await embed([question], { taskType: "RETRIEVAL_QUERY" });
    const hits = await searchByVector(queryVector!, resolved);
    console.log(
        `[knowledge] search topK=${resolved.topK} minScore=${resolved.minScore} hits=${hits.length} best=${hits[0]?.score.toFixed(3) ?? "-"}`,
    );
    return hits;
}

export async function deleteDocument(docId: string): Promise<number> {
    return deleteDocChunks(docId);
}

// ── Part 3: searchPolicies ───────────────────────────────────────────────────────────────
//
// The function Part 4 (RAG) and Mini 3 (agent tool) call. It adds three things on top of
// searchKnowledge: input validation, the TUNED topK/minScore defaults, and errors as data.
//   validate → embed(question, RETRIEVAL_QUERY) → nearest chunks above minScore → shaped results

// Failures that are "the outside world", not bugs: the embedding API, or the database being
// unreachable (checked: with the DB down, Prisma throws PrismaClientKnownRequestError, code
// ECONNREFUSED). Anything else (a TypeError, a Zod error on our own rows) is a bug and is thrown.
function isInfrastructureError(err: unknown): boolean {
    return (
        err instanceof LlmApiError ||
        err instanceof Prisma.PrismaClientKnownRequestError ||
        err instanceof Prisma.PrismaClientInitializationError ||
        err instanceof Prisma.PrismaClientUnknownRequestError
    );
}

export async function searchPolicies(input: SearchPoliciesInput): Promise<SearchPoliciesOutput> {
    const parsed = SearchPoliciesInputSchema.safeParse(input);
    if (!parsed.success) {
        return { ok: false, code: "INVALID_INPUT", message: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
    }
    const { query, topK, minScore, docIds } = parsed.data;
    try {
        const hits = await searchKnowledge(query, { topK, minScore, ...(docIds ? { docIds } : {}) });
        // chunkIndex is internal (ordering inside a document); the contract doesn't expose it.
        return { ok: true, results: hits.map(({ chunkIndex: _chunkIndex, ...rest }) => rest) };
    } catch (err) {
        if (!isInfrastructureError(err)) throw err;
        // Log the real cause on the server; the caller (and the model, in Mini 3) gets a short, safe message.
        const code = err instanceof Prisma.PrismaClientKnownRequestError ? err.code : err instanceof LlmApiError ? err.status : null;
        console.error(`[knowledge] searchPolicies failed: ${err instanceof Error ? err.name : "error"} ${code ?? ""}`.trim());
        return { ok: false, code: "SEARCH_FAILED", message: "Policy search is unavailable right now. Try again later." };
    }
}

// "Warranty Policy, p.3, §4.2 (Exclusions: …)" or 'FAQ, "Can I cancel my order?"'.
// Built from metadata in code, never from an LLM's memory (05-metadata-and-citations.md §3).
export function formatCitation(r: Pick<PolicyResult, "docTitle" | "page" | "section" | "sectionTitle">): string {
    if (r.section === null) return r.sectionTitle ? `${r.docTitle}, "${r.sectionTitle}"` : r.docTitle;
    const parts = [r.docTitle, r.page !== null ? `p.${r.page}` : null, `§${r.section}`].filter(Boolean).join(", ");
    return r.sectionTitle ? `${parts} (${r.sectionTitle})` : parts;
}
