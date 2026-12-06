// npm run check:pgvector   — no API call, to check pgvector is enabled and the embedding column exists. 
// If not, run `npx prisma migrate dev` to apply the migration.
// then checks the table and column the migration should have created.
import { prisma } from "../../src/core/prisma.js";

async function main() {
    const ext = await prisma.$queryRaw<{ extversion: string; schema: string }[]>`
        SELECT e.extversion, n.nspname AS schema
        FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname = 'vector'`;
    if (ext.length === 0) {
        console.log("❌ pgvector is not enabled. Run: npx prisma migrate dev   (the migration enables it)");
        process.exitCode = 1;
        return;
    }
    console.log(`✅ pgvector ${ext[0]!.extversion} enabled (schema "${ext[0]!.schema}")`);

    const [{ distance }] = await prisma.$queryRaw<{ distance: number }[]>`
        SELECT ('[1,2,3]'::vector <=> '[1,2,4]'::vector)::float8 AS distance`;
    console.log(`✅ '[1,2,3]' <=> '[1,2,4]' = ${distance.toFixed(4)}   (small: nearly the same direction)`);

    const column = await prisma.$queryRaw<{ type: string }[]>`
        SELECT format_type(a.atttypid, a.atttypmod) AS type
        FROM pg_attribute a
        WHERE a.attrelid = to_regclass('document_chunks') AND a.attname = 'embedding' AND NOT a.attisdropped`;
    if (column.length === 0) {
        console.log("❌ document_chunks.embedding not found. Run: npx prisma migrate dev");
        process.exitCode = 1;
        return;
    }
    const ok = column[0]!.type === "vector(768)";
    console.log(`${ok ? "✅" : "❌"} document_chunks.embedding is ${column[0]!.type}   (expected vector(768))`);
    if (!ok) process.exitCode = 1;

    const rows = await prisma.$queryRaw<{ doc_id: string; chunks: number }[]>`
        SELECT doc_id, count(*)::int AS chunks FROM document_chunks GROUP BY doc_id ORDER BY doc_id`;
    console.log(rows.length === 0 ? "ℹ️  no chunks stored yet (npm run kb:sample)" : "chunks per document:");
    for (const r of rows) console.log(`   ${r.doc_id.padEnd(28)} ${r.chunks}`);
}

main().finally(() => prisma.$disconnect());
