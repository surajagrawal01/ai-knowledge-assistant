// npm run kb:inspect                                   summary: chunks per document, sizes, warnings
// npm run kb:inspect -- warranty-policy                every chunk of one document, with metadata
// npm run kb:inspect -- shipping-policy --stage raw     raw extracted text per page (step ①)
// npm run kb:inspect -- shipping-policy --stage clean   cleaned blocks (step ②)
//
// NO API call, NO database: it runs steps ①–⑤ exactly as `kb:ingest` would and prints them.
// "Look at it" (03-cleaning-text.md §7): read this output once per document before ingesting.
import path from "node:path";
import {
    buildDocumentChunks,
    cleanPdfPages,
    DEFAULT_KB_DIR,
    extractPdfPages,
    KNOWLEDGE_DOCUMENTS,
} from "../../src/modules/knowledge/index.js";

function flag(name: string): string | undefined {
    const i = process.argv.indexOf(name);
    return i === -1 ? undefined : process.argv[i + 1];
}

const docId = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--stage");
const stage = flag("--stage") ?? "chunks";

async function summary() {
    console.log(`\nknowledge base: ${DEFAULT_KB_DIR}\n`);
    console.log("docId             pages  chunks  min   avg   max  (chars)");
    let total = 0;
    for (const doc of KNOWLEDGE_DOCUMENTS) {
        const built = await buildDocumentChunks(doc);
        const sizes = built.chunks.map((c) => c.content.length);
        total += sizes.length;
        const avg = Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length);
        console.log(
            `${doc.docId.padEnd(17)} ${String(built.pages ?? "-").padStart(5)}  ${String(sizes.length).padStart(6)}  ` +
            `${String(Math.min(...sizes)).padStart(4)} ${String(avg).padStart(5)} ${String(Math.max(...sizes)).padStart(5)}`,
        );
        for (const w of built.warnings) console.log(`  ⚠ ${w}`);
    }
    console.log(`${"total".padEnd(17)} ${"".padStart(5)}  ${String(total).padStart(6)}\n`);
    console.log("Details: npm run kb:inspect -- <docId>   (or --stage raw | clean)");
}

async function one(id: string) {
    const doc = KNOWLEDGE_DOCUMENTS.find((d) => d.docId === id);
    if (!doc) throw new Error(`unknown docId "${id}". Known: ${KNOWLEDGE_DOCUMENTS.map((d) => d.docId).join(", ")}`);

    if (stage === "raw" || stage === "clean") {
        if (doc.format !== "pdf") throw new Error(`--stage ${stage} is for PDFs; ${id} is Markdown (no extraction needed)`);
        const pages = await extractPdfPages(path.join(DEFAULT_KB_DIR, doc.file));
        if (stage === "raw") {
            for (const p of pages) console.log(`\n────── page ${p.page} (raw) ──────\n${p.text}`);
            return;
        }
        const cleaned = cleanPdfPages(pages);
        console.log(`\nremoved as header/footer/page number:\n${cleaned.removedLines.map((l) => `  - ${l}`).join("\n")}`);
        console.log(`dropped title block:\n${cleaned.titleBlock.map((l) => `  - ${l}`).join("\n")}\n`);
        for (const b of cleaned.blocks) console.log(`p.${b.page}  ${b.kind.padEnd(10)}  ${b.text}`);
        return;
    }

    const built = await buildDocumentChunks(doc);
    console.log(`\n${doc.docTitle} (${doc.docId}): ${built.chunks.length} chunks\n`);
    for (const c of built.chunks) {
        const where = [c.page !== null ? `p.${c.page}` : null, c.section ? `§${c.section}` : null].filter(Boolean).join(" ");
        console.log(`── #${String(c.chunkIndex).padStart(3, "0")}  ${where}  "${c.sectionTitle}"  (${c.content.length} chars)`);
        console.log(c.content.split("\n").map((l) => `   ${l}`).join("\n"));
    }
    for (const w of built.warnings) console.log(`⚠ ${w}`);
}

(docId ? one(docId) : summary()).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
});
