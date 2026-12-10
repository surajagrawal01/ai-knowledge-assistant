// The ONLY file that writes vector SQL
// Same idea as core/llm.ts being the only file that talks to Gemini: ingest and search
// call the plain functions below; nobody else touches `embedding`.
//
// Prisma declares `embedding` as Unsupported("vector(768)"), so:
//   - anything that reads or writes the vector → raw SQL ($executeRaw / $queryRaw)
//   - everything else (hashes, deletes, counts) → the normal Prisma client
// Every value goes in as a PARAMETER (tagged template), never concatenated into the SQL.
import { Prisma } from "@prisma/client";
import { prisma } from "../../core/prisma.js";
import { EMBEDDING_DIMENSIONS, splitIntoBatches } from "../../core/llm.js";
import { isFiniteVector, isNormalized, type Vector } from "../../core/vector.js";
import { ChunkHitSchema, type ChunkHit, type ChunkInput, type ResolvedSearchOptions } from "./knowledge.schema.js";

// A chunk ready to store: the input plus what the service derived for it.
export type StoredChunk = ChunkInput & {
    id: string;
    contentHash: string;
    embedding: Vector;
};

// What a re-ingest compares against to decide "skip or embed".
export type StoredChunkInfo = Omit<ChunkInput, "content"> & { id: string; contentHash: string };

// number[] → pgvector's text format "[0.012,-0.044,...]", checked first.
// A clear error from our code beats a database error halfway through an ingest.
export function toVectorLiteral(v: Vector): string {
    if (v.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(`toVectorLiteral: expected ${EMBEDDING_DIMENSIONS} dimensions, got ${v.length}`);
    }
    if (!isFiniteVector(v)) throw new Error("toVectorLiteral: vector contains NaN or Infinity");
    // embed() always normalises. An unnormalised vector here means someone bypassed embed(),
    // and its scores would not mean what 1 − (a <=> b) promises.
    if (!isNormalized(v)) throw new Error("toVectorLiteral: vector is not normalised (length ≠ 1)");
    return `[${v.join(",")}]`;
}

// 100 rows per INSERT keeps each statement well under Postgres's 65,535-parameter limit
// (10 params/row) and the text payload at ~1.5 MB.
const UPSERT_BATCH_SIZE = 100;

function buildUpsert(chunks: StoredChunk[]): Prisma.Sql {
    const rows = chunks.map(
        (c) => Prisma.sql`(
            ${c.id}, ${c.docId}, ${c.docTitle}, ${c.page}, ${c.section}, ${c.sectionTitle},
            ${c.chunkIndex}, ${c.content}, ${c.contentHash}, ${toVectorLiteral(c.embedding)}::vector
        )`,
    );
    // ON CONFLICT on (doc_id, chunk_index): re-storing "chunk 3 of shipping-policy" replaces it,
    // so running ingest twice gives the same rows, never duplicates (contract item 7).
    return Prisma.sql`
        INSERT INTO document_chunks
            (id, doc_id, doc_title, page, section, section_title, chunk_index, content, content_hash, embedding)
        VALUES ${Prisma.join(rows)}
        ON CONFLICT (doc_id, chunk_index) DO UPDATE SET
            id            = EXCLUDED.id,
            doc_title     = EXCLUDED.doc_title,
            page          = EXCLUDED.page,
            section       = EXCLUDED.section,
            section_title = EXCLUDED.section_title,
            content       = EXCLUDED.content,
            content_hash  = EXCLUDED.content_hash,
            embedding     = EXCLUDED.embedding`;
}

// Inserts or replaces chunks. All batches run in ONE transaction: a search running at the
// same moment sees either the old document or the new one, never half of each.
export async function upsertChunks(chunks: StoredChunk[]): Promise<number> {
    if (chunks.length === 0) return 0;
    const statements = splitIntoBatches(chunks, UPSERT_BATCH_SIZE).map((batch) => prisma.$executeRaw(buildUpsert(batch)));
    const counts = await prisma.$transaction(statements);
    return counts.reduce((sum, n) => sum + n, 0);
}

// Part 3: re-ingest ONE document = delete all its rows + insert the new ones, in ONE transaction
//. Search never sees a half-replaced document, and chunks that
// disappeared (the document got shorter) are gone. If anything fails, the old rows stay.
export async function replaceDocChunks(docId: string, chunks: StoredChunk[]): Promise<{ deleted: number; inserted: number }> {
    const foreign = chunks.find((c) => c.docId !== docId);
    if (foreign) throw new Error(`replaceDocChunks: chunk ${foreign.id} does not belong to ${docId}`);
    const inserts = splitIntoBatches(chunks, UPSERT_BATCH_SIZE).map((batch) => prisma.$executeRaw(buildUpsert(batch)));
    const [deleted, ...counts] = await prisma.$transaction([prisma.documentChunk.deleteMany({ where: { docId } }), ...inserts]);
    return { deleted: deleted.count, inserted: counts.reduce((sum: number, n) => sum + Number(n), 0) };
}

// Which documents are in the table, and how many chunks each. Ingest uses it to spot leftovers
// that would otherwise pollute real search results.
export async function listStoredDocuments(): Promise<{ docId: string; chunks: number }[]> {
    const groups = await prisma.documentChunk.groupBy({ by: ["docId"], _count: { _all: true }, orderBy: { docId: "asc" } });
    return groups.map((g) => ({ docId: g.docId, chunks: g._count._all }));
}

// No vector involved → the normal Prisma client.
export async function getStoredChunks(docIds: string[]): Promise<StoredChunkInfo[]> {
    if (docIds.length === 0) return [];
    return prisma.documentChunk.findMany({
        where: { docId: { in: docIds } },
        select: {
            id: true, docId: true, docTitle: true, page: true, section: true,
            sectionTitle: true, chunkIndex: true, contentHash: true,
        },
        orderBy: [{ docId: "asc" }, { chunkIndex: "asc" }],
    });
}

export async function deleteDocChunks(docId: string): Promise<number> {
    const { count } = await prisma.documentChunk.deleteMany({ where: { docId } });
    return count;
}

export async function countChunks(): Promise<number> {
    return prisma.documentChunk.count();
}

// The similarity query from 03-similarity-queries.md §3–5. Exported so the offline tests can
// check its shape (parameterised, ORDER BY the distance expression) without a database.
export function buildSearchQuery(query: Vector, options: ResolvedSearchOptions): Prisma.Sql {
    const q = toVectorLiteral(query);
    const docFilter = options.docIds
        ? Prisma.sql`AND doc_id = ANY(${options.docIds}::text[])`
        : Prisma.empty;
    // ORDER BY the distance expression, not "score DESC": that's the form an HNSW index can serve
    // (04-indexes-and-performance.md §6). The WHERE threshold is what lets search return ZERO rows.
    return Prisma.sql`
        SELECT id,
               doc_id        AS "docId",
               doc_title     AS "docTitle",
               page,
               section,
               section_title AS "sectionTitle",
               chunk_index   AS "chunkIndex",
               content,
               1 - (embedding <=> ${q}::vector) AS score
        FROM document_chunks
        WHERE embedding IS NOT NULL
          AND 1 - (embedding <=> ${q}::vector) >= ${options.minScore}
          ${docFilter}
        ORDER BY embedding <=> ${q}::vector
        LIMIT ${options.topK}`;
}

// Best match first; at most topK rows; [] when nothing reaches minScore (contract items 4–6).
// `query` must be a RETRIEVAL_QUERY embedding: the service makes sure of that.
export async function searchByVector(query: Vector, options: ResolvedSearchOptions): Promise<ChunkHit[]> {
    const rows = await prisma.$queryRaw<unknown[]>(buildSearchQuery(query, options));
    return rows.map((row) => ChunkHitSchema.parse(row));
}