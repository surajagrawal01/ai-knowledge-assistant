// npm run try:policies -- "Is a laptop with a dead battery covered after 8 months?"
// npm run try:policies -- "Do we sell refrigerators?"
// npm run try:policies -- "How long to Jaipur?" --all     also show the full top 10, below-threshold rows included
//
// Calls searchPolicies exactly like Part 4 and Mini 3 will (tuned topK + minScore), and prints
// each result with its citation. With --all it also prints the raw ranking, so you can see
// WHERE the threshold cuts (06-retrieval-tuning.md §3).
import { prisma } from "../../src/core/prisma.js";
import { DEFAULT_MIN_SCORE, DEFAULT_TOP_K, formatCitation, searchKnowledge, searchPolicies } from "../../src/modules/knowledge/index.js";

const query = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "Is a laptop with a dead battery covered after 8 months?";

async function main() {
    const out = await searchPolicies({ query });
    console.log(`\nQ: "${query}"   topK=${DEFAULT_TOP_K}  minScore=${DEFAULT_MIN_SCORE}\n`);
    if (!out.ok) {
        console.log(`❌ ${out.code}: ${out.message}`);
        return;
    }
    if (out.results.length === 0) {
        console.log("results: []  → nothing relevant. Part 4 will say \"I couldn't find this in our policies\" without calling the LLM.");
    }
    out.results.forEach((r, i) => {
        console.log(`${i + 1}. ${r.score.toFixed(3)}  ${formatCitation(r)}   [${r.id}]`);
        console.log(`   ${r.content.split("\n").slice(1).join(" ").slice(0, 150)}…`);
    });

    if (process.argv.includes("--all")) {
        const hits = await searchKnowledge(query, { topK: 10, minScore: -1 });
        console.log(`\nfull ranking (no threshold):`);
        let cut = false;
        hits.forEach((h, i) => {
            if (!cut && h.score < DEFAULT_MIN_SCORE) {
                console.log(`   ─────────── minScore ${DEFAULT_MIN_SCORE} ───────────`);
                cut = true;
            }
            console.log(`${String(i + 1).padStart(3)}. ${h.score.toFixed(3)}  ${formatCitation(h)}`);
        });
    }
}

main().finally(() => prisma.$disconnect());
