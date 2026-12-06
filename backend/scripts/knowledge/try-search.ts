// npm run try:search -- "My order to Jaipur shipped 9 days ago. Is that late?"
// npm run try:search -- "Do you sell refrigerators?" --min 0.65
// npm run try:search -- "warranty on phones" --top 3 --doc sample-warranty-policy
//
// One embed call (RETRIEVAL_QUERY), one similarity query. Prints the rows so you can
// "check by eye" (03-similarity-queries.md §6). Default: NO threshold, so you see the full
// ranking; pass --min to see which rows the threshold drops.
import { prisma } from "../../src/core/prisma.js";
import { DEFAULT_TOP_K, searchKnowledge } from "../../src/modules/knowledge/index.js";

function flag(name: string): string | undefined {
    const i = process.argv.indexOf(name);
    return i === -1 ? undefined : process.argv[i + 1];
}

const flags = new Set(["--top", "--min", "--doc"]);
const question = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !flags.has(all[i - 1] ?? ""))
    ?? "My order to Jaipur shipped 9 days ago. Is that late?";
const topK = Number(flag("--top") ?? DEFAULT_TOP_K);
const minScore = Number(flag("--min") ?? -1);
const doc = flag("--doc");

async function main() {
    const hits = await searchKnowledge(question, { topK, minScore, ...(doc ? { docIds: [doc] } : {}) });

    console.log(`\nQ: "${question}"   topK=${topK}  minScore=${minScore === -1 ? "off" : minScore}${doc ? `  doc=${doc}` : ""}\n`);
    if (hits.length === 0) {
        console.log("0 rows → nothing is close enough. Part 4 will answer \"I couldn't find this\".");
        return;
    }
    console.log("rank  score  id                              source");
    hits.forEach((h, i) => {
        const where = [h.docTitle, h.page !== null ? `p.${h.page}` : null, h.section ? `§${h.section}` : null].filter(Boolean).join(", ");
        console.log(`${String(i + 1).padStart(4)}  ${h.score.toFixed(3)}  ${h.id.padEnd(30)}  ${where}`);
        console.log(`             ${h.content.slice(0, 110)}${h.content.length > 110 ? "…" : ""}`);
    });
}

main().finally(() => prisma.$disconnect());
