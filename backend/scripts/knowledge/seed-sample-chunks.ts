// npm run kb:sample              — embed + store the 8 hand-written chunks (1 API call the first time, 0 after)
// npm run kb:sample -- --clear   — delete them again (no API call)
//
// Only touches docIds starting with "sample-"; customers, orders and tickets are never touched.
import { prisma } from "../../src/core/prisma.js";
import { deleteDocument, storeChunks } from "../../src/modules/knowledge/index.js";
import { loadSampleChunks, sampleDocIds, toChunkInput } from "../../evals/knowledge/pgvector/sample.js";

async function main() {
    const chunks = loadSampleChunks();

    if (process.argv.includes("--clear")) {
        for (const docId of sampleDocIds(chunks)) {
            console.log(`deleted ${await deleteDocument(docId)} chunks of ${docId}`);
        }
        return;
    }

    const result = await storeChunks(chunks.map(toChunkInput));
    console.log(`\n${result.total} sample chunks: ${result.embedded} embedded + stored, ${result.skipped} unchanged (skipped)`);
    if (result.embedded === 0) console.log("Nothing changed, so no API call was made. That's content_hash at work.");
    console.log('Next: npm run try:search -- "My order to Jaipur shipped 9 days ago. Is that late?"');
}

main().finally(() => prisma.$disconnect());
