// npm run eval:retrieval   — REAL Gemini embeddings + REAL database (run `npm run kb:ingest` first).
//
// For every case in knowledge-eval-cases.json:
//   1. searchKnowledge(q, top 10, no threshold)  → the full ranking: hit@5, recall@5, MRR, calibration
//   2. searchPolicies(q)                          → what Part 4 will actually get: decides pass / fail
// Pass bar (decided BEFORE looking, 08 §3): ≥ 18/20 cases pass AND every out-of-scope case is empty.
// ~40 embed calls (two per question). No chat model is involved anywhere.
import { prisma } from "../../../src/core/prisma.js";
import {
    DEFAULT_MIN_SCORE,
    DEFAULT_TOP_K,
    formatCitation,
    KNOWLEDGE_DOCUMENTS,
    listStoredDocuments,
    searchKnowledge,
    searchPolicies,
    type ChunkHit,
} from "../../../src/modules/knowledge/index.js";
import {
    calibrationGap,
    casePasses,
    hitAtK,
    loadCases,
    mean,
    rankOf,
    recallAtK,
    reciprocalRank,
    type Expected,
} from "./metrics.js";

const describe = (e: Expected) => ("section" in e ? `${e.doc_id} §${e.section}` : `${e.doc_id} "${e.question}"`);

async function main() {
    const { retrieval: cases, passBar } = loadCases();
    const k = passBar.k;

    const stored = new Set((await listStoredDocuments()).map((d) => d.docId));
    const missing = KNOWLEDGE_DOCUMENTS.filter((d) => !stored.has(d.docId)).map((d) => d.docId);
    if (missing.length > 0) throw new Error(`not ingested: ${missing.join(", ")}. Run: npm run kb:ingest`);

    console.log(`\nretrieval eval: ${cases.length} cases · searchPolicies topK=${DEFAULT_TOP_K} minScore=${DEFAULT_MIN_SCORE} · metrics @${k}\n`);
    console.log("case  pass  hit@5  rec@5   RR    best   right  type              question");

    const rows: { id: string; inScope: boolean; passed: boolean; hit: number; recall: number; rr: number; bestScore: number | null; rightChunkScore: number | null }[] = [];
    const failures: { id: string; question: string; expected: Expected[]; full: ChunkHit[]; returned: number }[] = [];

    for (const c of cases) {
        const full = await searchKnowledge(c.question, { topK: 10, minScore: -1 });
        const policy = await searchPolicies({ query: c.question });
        if (!policy.ok) throw new Error(`${c.id}: searchPolicies failed: ${policy.code} ${policy.message}`);

        const inScope = c.expected.length > 0;
        const passed = casePasses(c, policy.results);
        const hit = inScope ? hitAtK(c.expected, full, k) : 0;
        const recall = inScope ? recallAtK(c.expected, full, k) : 0;
        const rr = inScope ? reciprocalRank(c.expected, full) : 0;
        // Score of the best-ranked expected chunk (for calibration); null if it's not even in the top 10.
        const rightRanks = c.expected.map((e) => rankOf(e, full)).filter((r): r is number => r !== null);
        const rightChunkScore = rightRanks.length ? full[Math.min(...rightRanks) - 1]!.score : null;
        const bestScore = full[0]?.score ?? null;
        rows.push({ id: c.id, inScope, passed, hit, recall, rr, bestScore, rightChunkScore });
        if (!passed) failures.push({ id: c.id, question: c.question, expected: c.expected, full, returned: policy.results.length });

        const f = (n: number | null) => (n === null ? "  -  " : n.toFixed(3));
        console.log(
            `${c.id}   ${passed ? "✅" : "❌"}   ${inScope ? String(hit).padStart(3) : "  -"}   ${inScope ? recall.toFixed(2) : "  - "}  ${inScope ? rr.toFixed(2) : "  - "}  ` +
            `${f(bestScore)}  ${inScope ? f(rightChunkScore) : "  -  "}  ${c.type.padEnd(16)}  ${c.question}`,
        );
    }

    const inScope = rows.filter((r) => r.inScope);
    const outOfScope = rows.filter((r) => !r.inScope);
    const passedCount = rows.filter((r) => r.passed).length;
    const oosPassed = outOfScope.filter((r) => r.passed).length;

    console.log(`\nin-scope (${inScope.length}):  hit@${k} ${mean(inScope.map((r) => r.hit)).toFixed(2)}  ·  recall@${k} ${mean(inScope.map((r) => r.recall)).toFixed(2)}  ·  MRR ${mean(inScope.map((r) => r.rr)).toFixed(2)}`);
    console.log(`out-of-scope: ${oosPassed}/${outOfScope.length} correctly empty`);

    const gap = calibrationGap(rows);
    console.log(
        `\ncalibration: lowest right-chunk score (in-scope) ${gap.lowestRight?.toFixed(3) ?? "-"}  ·  ` +
        `highest score (out-of-scope) ${gap.highestOutOfScope?.toFixed(3) ?? "-"}  ·  ` +
        (gap.gap !== null && gap.gap > 0
            ? `gap ${gap.gap.toFixed(3)} → midpoint ${gap.midpoint!.toFixed(3)} (minScore is ${DEFAULT_MIN_SCORE})`
            : "NO GAP: the ranges overlap. Fix chunking/cleaning first; no threshold can separate them (06 §4)"),
    );

    for (const fl of failures) {
        console.log(`\n${fl.id}  "${fl.question}"   expected: ${fl.expected.map(describe).join(", ") || "nothing"}   searchPolicies returned ${fl.returned}`);
        fl.full.slice(0, 6).forEach((h, i) => {
            const right = fl.expected.some((e) => rankOf(e, [h]) !== null);
            console.log(`   ${i + 1}  ${h.score.toFixed(3)}  ${right ? "✔" : " "} ${formatCitation(h)}`);
        });
    }

    const ok = passedCount >= passBar.minPassed && (!passBar.outOfScopeMustAllPass || oosPassed === outOfScope.length);
    console.log(`\nRetrieval: ${passedCount}/${rows.length} (bar ≥ ${passBar.minPassed}, out-of-scope ${oosPassed}/${outOfScope.length} must be empty) ${ok ? "✅" : "❌"}`);
    if (!ok) process.exitCode = 1;
}

main().finally(() => prisma.$disconnect());
