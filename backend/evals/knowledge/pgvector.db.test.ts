// npm run test:pgvector:db   — REAL database (DATABASE_URL), NO API call (Gemini is mocked).
// Needs the Part 2 migration applied (npx prisma migrate dev).
//
// Proves the storage contract (05-how-it-connects.md §3) with hand-made vectors whose
// right answers we know exactly:
//   - the column really is vector(768) and rejects other sizes
//   - scores from SQL equal 1 − cosineDistance from core/vector.ts
//   - best first, at most topK, zero rows under the threshold, doc filter works
//   - upsert is idempotent; storeChunks skips unchanged chunks (no embed call)
// Only touches docIds starting with "test-pgvector-"; cleans them before and after.
import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { ai, EMBEDDING_DIMENSIONS } from "../../src/core/llm.js";
import { prisma } from "../../src/core/prisma.js";
import { cosineSimilarity, normalize, type Vector } from "../../src/core/vector.js";
import {
    chunkId,
    contentHash,
    getStoredChunks,
    searchByVector,
    storeChunks,
    upsertChunks,
    type ChunkInput,
    type StoredChunk,
} from "../../src/modules/knowledge/index.js";

const DOC_A = "test-pgvector-a";
const DOC_B = "test-pgvector-b";

async function clean() {
    await prisma.documentChunk.deleteMany({ where: { docId: { startsWith: "test-pgvector-" } } });
}

// Deterministic 768-d unit vectors. `mix` makes a query that is close to one base vector.
const base = (seed: number): Vector =>
    normalize(Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => Math.sin(seed * 97.13 + i * 0.731)));
const mix = (parts: [Vector, number][]): Vector =>
    normalize(Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => parts.reduce((s, [v, w]) => s + v[i]! * w, 0)));

const V = [base(1), base(2), base(3), base(4)];

function row(docId: string, chunkIndex: number, embedding: Vector, content = `chunk ${chunkIndex} of ${docId}`): StoredChunk {
    return {
        id: chunkId(docId, chunkIndex), docId, docTitle: docId.toUpperCase(), page: chunkIndex + 1,
        section: `${chunkIndex + 1}.1`, sectionTitle: null, chunkIndex, content,
        contentHash: contentHash(content), embedding,
    };
}

// Search only our test rows: real chunks may also live in this database.
const OURS = { docIds: [DOC_A, DOC_B] };

before(clean);
after(async () => {
    await clean();
    await prisma.$disconnect();
});

test("db: the column is vector(768) and Postgres rejects any other size", async () => {
    const [{ type }] = await prisma.$queryRaw<{ type: string }[]>`
        SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
        WHERE attrelid = 'document_chunks'::regclass AND attname = 'embedding'`;
    assert.equal(type, "vector(768)");
    // Bypass toVectorLiteral on purpose to see the database's own check.
    await assert.rejects(
        prisma.$executeRaw`INSERT INTO document_chunks (id, doc_id, doc_title, chunk_index, content, content_hash, embedding)
                           VALUES ('test-pgvector-a#999', ${DOC_A}, 'x', 999, 'x', 'x', '[1,2,3]'::vector)`,
        /expected 768 dimensions, not 3/,
    );
});

test("db: scores equal 1 − cosine distance from core/vector.ts, best first, metadata round-trips", async () => {
    await upsertChunks([row(DOC_A, 0, V[0]!), row(DOC_A, 1, V[1]!), row(DOC_A, 2, V[2]!), row(DOC_B, 0, V[3]!)]);
    const q = mix([[V[1]!, 1], [V[2]!, 0.4], [V[0]!, 0.1]]);   // clearly closest to chunk 1

    const hits = await searchByVector(q, { topK: 5, minScore: -1, ...OURS });
    assert.equal(hits.length, 4);
    for (let i = 1; i < hits.length; i++) assert.ok(hits[i - 1]!.score >= hits[i]!.score, "sorted best first");

    // The fake vectors aren't orthogonal, so don't guess the order by hand:
    // compute it in JS with Part 1's cosineSimilarity and demand the database agrees.
    const byId = new Map([[chunkId(DOC_A, 0), V[0]!], [chunkId(DOC_A, 1), V[1]!], [chunkId(DOC_A, 2), V[2]!], [chunkId(DOC_B, 0), V[3]!]]);
    const jsOrder = [...byId.entries()]
        .sort(([, a], [, b]) => cosineSimilarity(q, b) - cosineSimilarity(q, a))
        .map(([id]) => id);
    assert.equal(jsOrder[0], chunkId(DOC_A, 1));
    assert.deepEqual(hits.map((h) => h.id), jsOrder, "SQL ranking = JS ranking");
    for (const h of hits) {
        // pgvector stores float4, so allow ~1e-6 rounding.
        const expected = cosineSimilarity(q, byId.get(h.id)!);
        assert.ok(Math.abs(h.score - expected) < 1e-5, `${h.id}: sql ${h.score} vs js ${expected}`);
    }

    const top = hits[0]!;
    assert.deepEqual(
        { docId: top.docId, docTitle: top.docTitle, page: top.page, section: top.section, sectionTitle: top.sectionTitle, chunkIndex: top.chunkIndex },
        { docId: DOC_A, docTitle: DOC_A.toUpperCase(), page: 2, section: "2.1", sectionTitle: null, chunkIndex: 1 },
    );
});

test("db: topK caps the rows; minScore can return ZERO rows; docIds filters", async () => {
    const q = mix([[V[1]!, 1], [V[2]!, 0.4]]);
    assert.equal((await searchByVector(q, { topK: 2, minScore: -1, ...OURS })).length, 2);

    const strict = await searchByVector(q, { topK: 5, minScore: 0.99, ...OURS });
    assert.equal(strict.length, 0, "nothing reaches 0.99 → empty, so Part 4 can say 'I couldn't find this'");

    const scoreOf1 = cosineSimilarity(q, V[1]!);
    const justBelow = await searchByVector(q, { topK: 5, minScore: scoreOf1 - 1e-4, ...OURS });
    assert.deepEqual(justBelow.map((h) => h.id), [chunkId(DOC_A, 1)], "threshold keeps only rows at or above it");

    const onlyB = await searchByVector(q, { topK: 5, minScore: -1, docIds: [DOC_B] });
    assert.deepEqual(onlyB.map((h) => h.docId), [DOC_B]);
});

test("db: upsert on (doc_id, chunk_index) replaces, never duplicates", async () => {
    const countA = () => prisma.documentChunk.count({ where: { docId: DOC_A } });
    const beforeCount = await countA();
    await upsertChunks([row(DOC_A, 0, V[3]!, "chunk 0 of A, edited")]);
    assert.equal(await countA(), beforeCount);

    const [stored] = await getStoredChunks([DOC_A]);
    assert.equal(stored!.contentHash, contentHash("chunk 0 of A, edited"));
    // The new vector is what's searched now: V[3] is chunk 0's vector after the edit.
    const [hit] = await searchByVector(V[3]!, { topK: 1, minScore: -1, docIds: [DOC_A] });
    assert.equal(hit!.id, chunkId(DOC_A, 0));
    assert.ok(hit!.score > 0.9999);
});

test("db: storeChunks embeds new/changed chunks only (Gemini mocked)", async (t: TestContext) => {
    t.mock.method(console, "log", () => {});
    const calls: string[][] = [];
    t.mock.method(ai.models, "embedContent", async (params: { contents: string[] }) => {
        calls.push(params.contents);
        return { embeddings: params.contents.map((_, i) => ({ values: base(100 + calls.length * 10 + i) })) };
    });

    const chunks: ChunkInput[] = [0, 1, 2].map((i) => ({
        docId: DOC_B, docTitle: "Doc B", page: null, section: null, sectionTitle: null, chunkIndex: i + 10, content: `B text ${i}`,
    }));

    const first = await storeChunks(chunks);
    assert.deepEqual(first, { total: 3, embedded: 3, skipped: 0 });

    const second = await storeChunks(chunks);
    assert.deepEqual(second, { total: 3, embedded: 0, skipped: 3 });
    assert.equal(calls.length, 1, "the re-run made no API call");

    const changed = chunks.map((c, i) => (i === 1 ? { ...c, content: "B text 1, edited" } : i === 2 ? { ...c, docTitle: "Doc B v2" } : c));
    const third = await storeChunks(changed);
    assert.deepEqual(third, { total: 3, embedded: 2, skipped: 1 }, "changed content AND changed metadata are re-stored");
    assert.deepEqual(calls.at(-1), ["B text 1, edited", "B text 2"]);

    await assert.rejects(storeChunks([chunks[0]!, chunks[0]!]), /duplicate chunk/);
    await assert.rejects(storeChunks([{ ...chunks[0]!, docId: "Bad Id" }]), /docId/);
});
