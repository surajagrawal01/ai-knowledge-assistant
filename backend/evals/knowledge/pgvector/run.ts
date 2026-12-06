// npm run eval:pgvector   — real Gemini + real database.
//
// 1. Stores the 8 sample chunks (embeds only new/changed ones), then stores them AGAIN
//    and checks that the second run embeds nothing (re-runnable, contract item 7).
// 2. Asks each question with NO threshold and checks the expected chunk comes first.
// 3. Checks that out-of-scope questions score below every in-scope question's best match,
//    and that the threshold placed in that gap returns ZERO rows for them (contract item 5).
// 4. Checks a doc filter only returns that document.
// Cost: ~13 embed calls the first time (1 batch of 8 chunks + 12 questions), 12 after that.
import { prisma } from "../../../src/core/prisma.js";
import { DEFAULT_MIN_SCORE, searchKnowledge, storeChunks } from "../../../src/modules/knowledge/index.js";
import { labelsById, loadCases, loadSampleChunks, toChunkInput } from "./sample.js";

type Result = { id: string; level: "core" | "info"; pass: boolean; detail: string; note?: string };

// Silence the per-call [llm] / [knowledge] log lines so the report is readable.
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const log = console.log;
    console.log = () => {};
    try {
        return await fn();
    } finally {
        console.log = log;
    }
};

const chunks = loadSampleChunks();
const cases = loadCases(chunks);
const labels = labelsById(chunks);
const label = (id: string | undefined) => (id ? labels.get(id) ?? id : "—");
const results: Result[] = [];

try {
    // ── 1. store + re-store ──
    const first = await quiet(() => storeChunks(chunks.map(toChunkInput)));
    const second = await quiet(() => storeChunks(chunks.map(toChunkInput)));
    results.push({
        id: "S01", level: "core", pass: second.embedded === 0 && second.skipped === chunks.length,
        detail: `first run embedded=${first.embedded} skipped=${first.skipped}; second run embedded=${second.embedded} skipped=${second.skipped}`,
        note: "Storing the same chunks twice embeds nothing the second time",
    });

    // ── 2. top-1 per question (no threshold: we want to see the real ranking) ──
    const bestInScope: number[] = [];
    for (const c of cases.top) {
        const hits = await quiet(() => searchKnowledge(c.question, { topK: 3, minScore: -1 }));
        const top = hits[0];
        if (c.level === "core" && top) bestInScope.push(top.score);
        const runnerUp = hits[1] ? `, then ${label(hits[1].id)} ${hits[1].score.toFixed(3)}` : "";
        results.push({
            id: c.id, level: c.level, pass: label(top?.id) === c.expected,
            detail: `top = ${label(top?.id)} (${top?.score.toFixed(3) ?? "-"})${runnerUp}; expected ${c.expected}`,
            note: c.note ?? c.question,
        });
    }

    // ── 3. out of scope: below the in-scope floor, and filtered out by the threshold ──
    const floor = Math.min(...bestInScope);
    for (const n of cases.outOfScope) {
        const [best] = await quiet(() => searchKnowledge(n.question, { topK: 1, minScore: -1 }));
        const bestScore = best?.score ?? -1;
        results.push({
            id: n.id, level: "core", pass: bestScore < floor,
            detail: `best ${bestScore.toFixed(3)} (${label(best?.id)}) < weakest in-scope best ${floor.toFixed(3)}`,
            note: `"${n.question}" ranks below every in-scope question`,
        });
        const filtered = await quiet(() => searchKnowledge(n.question, { minScore: DEFAULT_MIN_SCORE }));
        results.push({
            id: `${n.id}t`, level: "info", pass: filtered.length === 0,
            detail: `with minScore ${DEFAULT_MIN_SCORE}: ${filtered.length} rows`,
            note: "Placeholder threshold returns nothing for it (Part 3 tunes minScore)",
        });
    }

    // ── 4. metadata filter ──
    const f = cases.filter;
    const filteredHits = await quiet(() => searchKnowledge(f.question, { topK: 5, minScore: -1, docIds: f.docIds }));
    results.push({
        id: f.id, level: "core",
        pass: filteredHits.length > 0 && filteredHits.every((h) => f.docIds.includes(h.docId)),
        detail: `${filteredHits.length} hits, docs = ${[...new Set(filteredHits.map((h) => h.docId))].join(", ")}`,
        note: f.note,
    });

    // ── report ──
    console.log(`\npgvector eval · ${chunks.length} sample chunks · ${cases.top.length + cases.outOfScope.length + 1} questions\n`);
    for (const r of results) {
        console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.id.padEnd(4)} ${r.level.padEnd(4)}  ${r.detail}`);
        if (r.note) console.log(`            ${r.note}`);
    }
    const core = results.filter((r) => r.level === "core");
    const passed = core.filter((r) => r.pass).length;
    const oos = results.filter((r) => /^N\d+$/.test(r.id)).map((r) => Number(r.detail.split(" ")[1]));
    console.log(`\nGap for minScore: out-of-scope best ≤ ${Math.max(...oos).toFixed(3)}, in-scope best ≥ ${floor.toFixed(3)} (placeholder now ${DEFAULT_MIN_SCORE})`);
    console.log(`\nCore: ${passed}/${core.length} ${passed === core.length ? "✅" : "❌"}  (pass bar: all core checks)`);
    process.exitCode = passed === core.length ? 0 : 1;
} finally {
    await prisma.$disconnect();
}
