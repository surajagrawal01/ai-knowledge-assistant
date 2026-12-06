// npm run explain:search   — no API call; needs some stored chunks (npm run kb:sample).
//
// The 04-indexes-and-performance.md experiment, made safe:
//   1. EXPLAIN ANALYZE the similarity query as it runs today (no index → Seq Scan + Sort)
//   2. inside a transaction: CREATE an HNSW index, force the planner to use it, EXPLAIN again,
//      compare the top-K ids with the exact result (recall)
//   3. ROLLBACK: the index disappears again
// Why roll back instead of keeping the index? At ~300 rows Postgres picks the sequential scan
// anyway (it's cheaper), so the index would be unused complexity. Rule: measure before optimising.
// If Mini 3 makes the table big, add the index in a Prisma migration (see the build README).
import { Prisma } from "@prisma/client";
import { prisma } from "../../src/core/prisma.js";

const K = 5;
class Rollback extends Error {}

// Postgres prints the full 768-number literal inside the plan; shorten it so the plan stays readable.
const plan = (rows: { "QUERY PLAN": string }[]) =>
    rows.map((r) => `    ${r["QUERY PLAN"].replace(/'\[[^\]]+\]'/g, "'[…768 numbers…]'")}`).join("\n");

// The same shape as chunk-store's buildSearchQuery (ORDER BY the distance expression + LIMIT),
// reduced to ids so the plans stay short.
const knn = (q: string) => Prisma.sql`
    SELECT id FROM document_chunks ORDER BY embedding <=> ${q}::vector LIMIT ${K}`;

async function main() {
    // Use a stored chunk's own vector as the "question": no embed call needed.
    const sample = await prisma.$queryRaw<{ id: string; v: string }[]>`
        SELECT id, embedding::text AS v FROM document_chunks WHERE embedding IS NOT NULL ORDER BY id LIMIT 1`;
    if (sample.length === 0) {
        console.log("No chunks stored. Run: npm run kb:sample");
        return;
    }
    const q = sample[0]!.v;
    const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM document_chunks`;
    console.log(`query vector = embedding of ${sample[0]!.id}   rows in table = ${n}\n`);

    const exact = (await prisma.$queryRaw<{ id: string }[]>(knn(q))).map((r) => r.id);
    const before = await prisma.$queryRaw<{ "QUERY PLAN": string }[]>(Prisma.sql`EXPLAIN ANALYZE ${knn(q)}`);
    console.log("1) no index (exact search):\n" + plan(before) + "\n");

    try {
        await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`CREATE INDEX document_chunks_embedding_hnsw_tmp
                ON document_chunks USING hnsw (embedding vector_cosine_ops)`;
            // Tiny table → the planner would (correctly) still choose Seq Scan. Force the index to see it work.
            await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
            const after = await tx.$queryRaw<{ "QUERY PLAN": string }[]>(Prisma.sql`EXPLAIN ANALYZE ${knn(q)}`);
            const approx = (await tx.$queryRaw<{ id: string }[]>(knn(q))).map((r) => r.id);
            console.log("2) HNSW index (vector_cosine_ops), seq scan disabled:\n" + plan(after) + "\n");
            const found = approx.filter((id) => exact.includes(id)).length;
            console.log(`   recall@${K}: ${found}/${exact.length} of the exact top-${K} ids returned by the index`);
            throw new Rollback();
        }, { timeout: 60_000 });
    } catch (err) {
        if (!(err instanceof Rollback)) throw err;
    }
    console.log("\n3) rolled back: the temporary index is gone. Look for 'Seq Scan' in 1) and 'Index Scan using …hnsw…' in 2).");
}

main().finally(() => prisma.$disconnect());
