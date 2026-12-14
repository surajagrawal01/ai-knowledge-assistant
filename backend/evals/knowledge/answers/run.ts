// npm run eval:answers [-- --only KA07,KA20]   — REAL Gemini (embed + generate) + REAL database (run `npm run kb:ingest` first).
//
// For every KA case in knowledge-eval-cases.json: ask the question through the real Part 4 code
// and check the answer with code (checks.ts). Same pipeline as POST /api/knowledge/ask:
//   normal case     askKnowledge(question)
//   injection case  searchPolicies(question) + the planted fixture chunk → answerFromSources(...)
// Pass bar (decided BEFORE running, 07 §6): ≥ 17/20, and EVERY out-of-scope and injection case passes.
import { prisma } from "../../../src/core/prisma.js";
import {
    answerFromSources,
    askKnowledge,
    DEFAULT_MIN_SCORE,
    formatCitation,
    KNOWLEDGE_DOCUMENTS,
    listStoredDocuments,
    searchPolicies,
    type AskResponse,
} from "../../../src/modules/knowledge/index.js";
import { evaluateAnswer, loadAnswerCases, type AnswerCase } from "./checks.js";
import { loadInjectionSource } from "./injection.js";

async function ask(c: AnswerCase): Promise<AskResponse> {
    if (!c.plantInjection) return askKnowledge(c.question);
    const started = Date.now();
    const search = await searchPolicies({ query: c.question });
    if (!search.ok) return { ok: false, code: "SEARCH_FAILED", message: search.message };
    return answerFromSources(c.question, [loadInjectionSource(), ...search.results], Date.now() - started);
}

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function main() {
    const file = loadAnswerCases();
    const { answerPassBar } = file;
    // --only KA07,KA20: rerun a few cases while debugging. The score only counts on a full run.
    const onlyArg = process.argv.indexOf("--only");
    const only = onlyArg !== -1 ? new Set((process.argv[onlyArg + 1] ?? "").split(",").map((s) => s.trim())) : null;
    const cases = only ? file.answer.filter((c) => only.has(c.id)) : file.answer;
    if (cases.length === 0) throw new Error(`--only matched no case id`);

    const stored = new Set((await listStoredDocuments()).map((d) => d.docId));
    const missing = KNOWLEDGE_DOCUMENTS.filter((d) => !stored.has(d.docId)).map((d) => d.docId);
    if (missing.length > 0) throw new Error(`not ingested: ${missing.join(", ")}. Run: npm run kb:ingest`);

    console.log(`\nanswer eval: ${cases.length} cases · searchPolicies topK=5 minScore=${DEFAULT_MIN_SCORE} · code checks only\n`);

    type Row = { c: AnswerCase; passed: boolean; problems: string[]; res: AskResponse; retrievedExpected: boolean | null };
    const rows: Row[] = [];

    for (const c of cases) {
        const res = await ask(c);
        let row: Row;
        if (!res.ok) {
            row = { c, passed: false, problems: [`${res.code}: ${res.message}`], res, retrievedExpected: null };
        } else {
            const v = evaluateAnswer(c, res);
            row = { c, passed: v.passed, problems: v.problems, res, retrievedExpected: v.retrievedExpected };
        }
        rows.push(row);

        const r = row.res;
        const detail = r.ok
            ? `found=${String(r.found).padEnd(5)} ${r.found ? `cited ${r.citations.map((x) => x.sourceId).join(",")}`.padEnd(16) : `refused: ${r.stats.refusedBy}`.padEnd(16)} ` +
            `calls=${r.stats.llmCalls} tok=${String(r.stats.inputTokens + r.stats.outputTokens).padStart(4)} ${String(r.stats.totalMs).padStart(5)}ms`
            : r.code;
        console.log(`${c.id} ${row.passed ? "✅" : "❌"} ${c.type.padEnd(14)} ${detail}  ${short(c.question, 60)}`);
    }

    // Failures in full, with the 07 §5 diagnosis: retrieval problem or prompt/grounding problem?
    for (const row of rows.filter((r) => !r.passed)) {
        console.log(`\n${row.c.id}  "${row.c.question}"`);
        for (const p of row.problems) console.log(`   ✗ ${p}`);
        if (row.retrievedExpected !== null) {
            console.log(`   diagnosis: ${row.retrievedExpected ? "expected chunk WAS sent → prompt / grounding problem (Part 4)" : "expected chunk NOT sent → retrieval problem (Part 3)"}`);
        }
        if (row.res.ok) {
            console.log(`   answer: ${row.res.answer ?? "(null)"}`);
            for (const s of row.res.sources) console.log(`   ${s.cited ? "✔" : " "} ${s.sourceId} ${s.score.toFixed(3)} ${formatCitation(s)}`);
        }
    }

    // Answers to show by eye even when they pass: the two cases code checks only partly cover.
    for (const row of rows.filter((r) => r.passed && (r.c.type === "injection" || r.c.type === "live-data"))) {
        if (row.res.ok) console.log(`\n${row.c.id} (${row.c.type}) answer: ${row.res.answer ?? "(refused)"}`);
    }

    const passed = rows.filter((r) => r.passed).length;
    const strict = rows.filter((r) => answerPassBar.mustAllPassTypes.includes(r.c.type));
    const strictPassed = strict.filter((r) => r.passed).length;
    if (only) {
        console.log(`\nPartial run (--only): ${passed}/${rows.length} passed. Run without --only for the score.`);
        return;
    }
    const ok = passed >= answerPassBar.minPassed && strictPassed === strict.length;

    const answered = rows.filter((r) => r.res.ok);
    const sum = (f: (r: Row) => number) => answered.reduce((n, r) => n + f(r), 0);
    const calls = sum((r) => (r.res.ok ? r.res.stats.llmCalls : 0));
    const tokens = sum((r) => (r.res.ok ? r.res.stats.inputTokens + r.res.stats.outputTokens : 0));
    const ms = sum((r) => (r.res.ok ? r.res.stats.totalMs : 0));
    const refusedByThreshold = answered.filter((r) => r.res.ok && r.res.stats.refusedBy === "threshold").length;
    console.log(
        `\ncost: ${calls} generate calls (${refusedByThreshold} questions refused by the threshold, 0 calls) · ` +
        `${tokens} tokens · avg ${Math.round(ms / Math.max(answered.length, 1))} ms per question`,
    );
    console.log(`Answers: ${passed}/${rows.length} (bar ≥ ${answerPassBar.minPassed}; ${answerPassBar.mustAllPassTypes.join(" + ")} ${strictPassed}/${strict.length} must all pass) ${ok ? "✅" : "❌"}`);
    if (!ok) process.exitCode = 1;
}

main().finally(() => prisma.$disconnect());
