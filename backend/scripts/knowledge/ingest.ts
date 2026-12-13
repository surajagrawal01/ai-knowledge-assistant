// npm run kb:ingest                          ingest every document in the manifest (only changed ones are embedded)
// npm run kb:ingest -- --only warranty-policy  just one document
// npm run kb:ingest -- --dry-run              steps ①–⑤ only: no API call, no database write
// npm run kb:ingest -- --force                re-embed everything (after changing EMBEDDING_MODEL or the prefix format)
// npm run kb:ingest -- --prune                also delete documents that aren't in the manifest (e.g. Part 2's sample-*)
//
// Re-runnable (07-ingestion-pipeline.md §3): a second run with nothing changed prints "unchanged"
// for every document and makes ZERO embed calls.
import { prisma } from "../../src/core/prisma.js";
import { ingestKnowledgeBase, listStoredDocuments } from "../../src/modules/knowledge/index.js";

const args = process.argv.slice(2);
const onlyIndex = args.indexOf("--only");
const only = onlyIndex === -1 ? undefined : (args[onlyIndex + 1] ?? "").split(",").filter(Boolean);

async function main() {
    const report = await ingestKnowledgeBase({
        only,
        force: args.includes("--force"),
        dryRun: args.includes("--dry-run"),
        prune: args.includes("--prune"),
    });

    console.log(`\ningest  ${new Date().toISOString().slice(0, 16).replace("T", " ")}${args.includes("--dry-run") ? "  (dry run: nothing embedded or stored)" : ""}`);
    for (const d of report.documents) {
        const icon = d.status === "failed" ? "❌" : "  ";
        console.log(`${icon}${d.docId.padEnd(17)} ${String(d.chunks).padStart(3)} chunks   ${d.status}${d.error ? `: ${d.error}` : ""}`);
        for (const w of d.warnings) console.log(`     ⚠ ${w}`);
    }
    const total = report.documents.reduce((n, d) => n + d.chunks, 0);
    console.log(`  ${"total".padEnd(17)} ${String(total).padStart(3)} chunks   embedded texts: ${report.embeddedTexts}   time: ${(report.ms / 1000).toFixed(1)} s`);

    if (report.pruned.length > 0) console.log(`\n🧹 pruned (not in the manifest): ${report.pruned.join(", ")}`);
    else if (report.leftovers.length > 0) {
        console.log(`\n⚠ in the table but not in the manifest: ${report.leftovers.join(", ")}`);
        console.log("  They take part in every search. Remove them with: npm run kb:ingest -- --prune");
    }
    if (!args.includes("--dry-run")) {
        const stored = await listStoredDocuments();
        console.log(`\ndocument_chunks now: ${stored.map((s) => `${s.docId}=${s.chunks}`).join("  ")}`);
    }
    if (report.documents.some((d) => d.status === "failed")) process.exitCode = 1;
}

main().finally(() => prisma.$disconnect());
