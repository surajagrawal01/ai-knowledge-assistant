//
//   storeChunks(chunks)        validate → hash → skip unchanged → embed (RETRIEVAL_DOCUMENT) → upsert
//   searchKnowledge(question)  embed (RETRIEVAL_QUERY) → ORDER BY embedding <=> q LIMIT k, above minScore
//
import { createHash } from "node:crypto";
import { z } from "zod";
import { embed } from "../../core/llm.js";
import { deleteDocChunks, getStoredChunks, searchByVector, upsertChunks, type StoredChunk, type StoredChunkInfo } from "./chunk-store.js";
import {
    ChunkInputSchema,
    SearchOptionsSchema,
    type ChunkHit,
    type ChunkInput,
    type SearchOptions,
    type StoreResult,
} from "./knowledge.schema.js";

// "shipping-policy#004": stable, readable, and the same on every re-ingest.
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
