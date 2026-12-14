// npm run try:ask -- "<question>" [--prompt] [--json]
//
// One question through the whole of Part 4, printed the way the /knowledge page shows it:
// the answer with citations, then every source that was sent to the model (cited ones ✔).
//   --prompt   also print the exact system + user message the model receives (no extra API call:
//              it re-runs searchPolicies, which costs one embed call)
//   --json     print the raw API response instead (what POST /api/knowledge/ask returns)
// Real Gemini (1 embed + 1–3 generate calls) and the real database: run `npm run kb:ingest` first.
import { prisma } from "../../src/core/prisma.js";
import {
    askKnowledge,
    buildRagUserMessage,
    formatCitation,
    NOT_FOUND_MESSAGE,
    prepareSources,
    RAG_SYSTEM_PROMPT,
    searchPolicies,
} from "../../src/modules/knowledge/index.js";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const question = args.filter((a) => !a.startsWith("--")).join(" ").trim()
    || "Is a laptop with a dead battery covered after 8 months?";

async function main() {
    if (flags.has("--prompt")) {
        const search = await searchPolicies({ query: question });
        if (search.ok) {
            const sources = prepareSources(search.results);
            console.log("\n──────── SYSTEM ────────\n" + RAG_SYSTEM_PROMPT);
            console.log("\n──────── USER ────────\n" + (sources.length ? buildRagUserMessage(sources, question) : "(no sources above the threshold: the model would NOT be called)"));
            console.log("──────────────────────\n");
        }
    }

    const res = await askKnowledge(question);
    if (flags.has("--json")) {
        console.log(JSON.stringify(res, null, 2));
        return;
    }

    console.log(`\nQ: "${question}"\n`);
    if (!res.ok) {
        console.log(`✗ ${res.code}: ${res.message}`);
        return;
    }

    if (!res.found) {
        console.log(`A: ${NOT_FOUND_MESSAGE}   (found: false, refused by: ${res.stats.refusedBy})`);
    } else {
        // Replace each [S1] marker with its real citation, like the page does.
        const label = new Map(res.citations.map((c) => [c.sourceId, c.label]));
        const text = res.answer!.replace(/\[(S\d+(?:, S\d+)*)\]/g, (_m, ids: string) =>
            ids.split(", ").map((id) => `[${label.get(id) ?? id}]`).join(""),
        );
        console.log(`A: ${text}\n`);
        console.log("Citations:");
        for (const c of res.citations) console.log(`  ${c.sourceId}  ${c.label}   [${c.chunkId}]`);
    }

    const cited = res.sources.filter((s) => s.cited).length;
    console.log(`\nSources sent to the model (${res.sources.length} retrieved, ${cited} cited):`);
    for (const s of res.sources) {
        console.log(`  ${s.cited ? "✔" : " "} ${s.sourceId}  ${s.score.toFixed(3)}  ${formatCitation(s)}`);
    }

    const st = res.stats;
    console.log(
        `\nstats: llmCalls=${st.llmCalls} tokens in=${st.inputTokens} out=${st.outputTokens} · ` +
        `search ${st.searchMs} ms · generate ${st.generateMs} ms · total ${st.totalMs} ms` +
        (st.droppedCitations.length ? ` · dropped invented: ${st.droppedCitations.join(", ")}` : ""),
    );
}

main().finally(() => prisma.$disconnect());
