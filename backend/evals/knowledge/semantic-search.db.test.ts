// npm run test:search:db   — REAL database (DATABASE_URL), NO API call (Gemini is mocked).
// Needs the Part 2 migration applied.
//
// Proves the ingest + search contract (07-ingestion-pipeline.md, 09-how-it-connects.md §5):
//   - ingest is idempotent: a second run embeds NOTHING and writes nothing
//   - a changed document is replaced whole; chunks that disappeared are deleted
//   - a failing document keeps its old rows, and the other documents still ingest
//   - replaceDocChunks is one transaction: a failing insert leaves the old rows untouched
//   - searchPolicies: best first, shaped output, [] under the threshold, doc filter
// Uses its own test documents (docIds "test-search-*") built from copies of the real files in a
// temp folder, so it never touches the real chunks. Cleans them before and after.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { ApiError } from "@google/genai";
import { ai, EMBEDDING_DIMENSIONS } from "../../src/core/llm.js";
import { prisma } from "../../src/core/prisma.js";
import { normalize, type Vector } from "../../src/core/vector.js";
import {
    DEFAULT_KB_DIR,
    getStoredChunks,
    ingestKnowledgeBase,
    replaceDocChunks,
    searchPolicies,
    upsertChunks,
    chunkId,
    contentHash,
    type KnowledgeDocument,
    type StoredChunk,
} from "../../src/modules/knowledge/index.js";

const FAQ = "test-search-faq";
const WARRANTY = "test-search-warranty";
const LEFTOVER = "test-search-leftover";
const TEST_DOCS: KnowledgeDocument[] = [
    { docId: FAQ, docTitle: "FAQ", file: "faq.md", format: "markdown", strategy: { kind: "faq" } },
    { docId: WARRANTY, docTitle: "Warranty Policy", file: "warranty-policy.pdf", format: "pdf", strategy: { kind: "clauses", maxChars: 1500 } },
];
const OURS = [FAQ, WARRANTY];

let kbDir = "";

async function clean() {
    await prisma.documentChunk.deleteMany({ where: { docId: { startsWith: "test-search-" } } });
}

before(async () => {
    await clean();
    kbDir = await mkdtemp(path.join(tmpdir(), "kb-test-"));
    await copyFile(path.join(DEFAULT_KB_DIR, "faq.md"), path.join(kbDir, "faq.md"));
    await copyFile(path.join(DEFAULT_KB_DIR, "warranty-policy.pdf"), path.join(kbDir, "warranty-policy.pdf"));
});
after(async () => {
    await clean();
    await rm(kbDir, { recursive: true, force: true });
    await prisma.$disconnect();
});

// A deterministic fake embedding: the same text always gets the same unit vector, different
// texts get unrelated ones. So "search for a chunk's exact text" must return that chunk first, score 1.
function fakeVector(text: string): Vector {
    const seed = createHash("sha256").update(text).digest().readUInt32BE(0);
    return normalize(Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => Math.sin(seed * 0.001 + i * 1.37 + (seed % 97) * i * 0.01)));
}

type EmbedParams = { contents: string[]; config: { taskType: string } };

function mockEmbed(t: TestContext, fail: (params: EmbedParams) => boolean = () => false) {
    const calls: EmbedParams[] = [];
    t.mock.method(ai.models, "embedContent", (async (params: EmbedParams) => {
        calls.push(params);
        if (fail(params)) throw new ApiError({ message: "API key not valid", status: 400 });
        return { embeddings: params.contents.map((text) => ({ values: fakeVector(text) })) };
    }) as never);
    t.mock.method(console, "log", () => { });
    t.mock.method(console, "warn", () => { });
    t.mock.method(console, "error", () => { });
    return calls;
}

const ingest = (extra: Parameters<typeof ingestKnowledgeBase>[0] = {}) => ingestKnowledgeBase({ documents: TEST_DOCS, kbDir, ...extra });

test("db: first ingest embeds and stores every chunk; a re-run embeds NOTHING", async (t) => {
    const calls = mockEmbed(t);
    const first = await ingest();
    assert.deepEqual(first.documents.map((d) => [d.docId, d.status]), [[FAQ, "ingested"], [WARRANTY, "ingested"]]);
    assert.equal(calls.length, 2, "one embed request per document");
    assert.ok(calls.every((c) => c.config.taskType === "RETRIEVAL_DOCUMENT"));
    const faqRows = await getStoredChunks([FAQ]);
    assert.equal(faqRows.length, 18);
    assert.deepEqual(faqRows.map((r) => r.id).slice(0, 2), [`${FAQ}#000`, `${FAQ}#001`]);

    const second = await ingest();
    assert.deepEqual(second.documents.map((d) => d.status), ["unchanged", "unchanged"]);
    assert.equal(calls.length, 2, "no new embed request");
    assert.equal(second.embeddedTexts, 0);
});

test("db: a changed document is replaced whole, and vanished chunks are deleted", async (t) => {
    const calls = mockEmbed(t);
    await ingest();   // make sure both are stored
    const before = calls.length;
    // Remove the last FAQ question (the "Support notes" group) → 17 questions.
    const faqPath = path.join(kbDir, "faq.md");
    const original = await readFile(faqPath, "utf8");
    await writeFile(faqPath, original.slice(0, original.indexOf("## Support notes")));
    try {
        const report = await ingest();
        assert.deepEqual(report.documents.map((d) => [d.docId, d.status]), [[FAQ, "ingested"], [WARRANTY, "unchanged"]]);
        assert.equal(calls.length - before, 1, "only the changed document is embedded");
        const rows = await getStoredChunks([FAQ]);
        assert.equal(rows.length, 17, "chunk #017 is gone, not left behind as a stale row");
        assert.ok(!rows.some((r) => r.sectionTitle === "Do premium customers get different policies?"));
    } finally {
        await writeFile(faqPath, original);
    }
});

test("db: if embedding fails, that document keeps its old rows and the others still ingest", async (t) => {
    mockEmbed(t);
    await ingest();
    const faqPath = path.join(kbDir, "faq.md");
    const original = await readFile(faqPath, "utf8");
    await writeFile(faqPath, original.replace("7-day return window", "7-day return window (edited)"));
    try {
        t.mock.restoreAll();
        mockEmbed(t, (params) => params.contents.some((c) => c.startsWith("FAQ ›")));   // FAQ embeds fail
        const report = await ingest({ force: true });
        const faq = report.documents.find((d) => d.docId === FAQ)!;
        assert.equal(faq.status, "failed");
        assert.match(faq.error ?? "", /400/);
        assert.equal(report.documents.find((d) => d.docId === WARRANTY)!.status, "ingested", "the next document still ran");
        const rows = await getStoredChunks([FAQ]);
        assert.equal(rows.length, 18, "old rows untouched");
        assert.ok(rows.every((r) => r.contentHash !== contentHash("never stored")));
    } finally {
        await writeFile(faqPath, original);
    }
});

test("db: replaceDocChunks is one transaction: a failing insert keeps the old rows", async (t) => {
    mockEmbed(t);
    await ingest();
    const old = await getStoredChunks([WARRANTY]);
    const row = (i: number, text: string): StoredChunk => ({
        id: chunkId(WARRANTY, i), docId: WARRANTY, docTitle: "Warranty Policy", page: 1, section: "1", sectionTitle: "X",
        chunkIndex: i, content: text, contentHash: contentHash(text), embedding: fakeVector(text),
    });
    // Two rows with the same (doc_id, chunk_index) in ONE insert → Postgres refuses the statement.
    await assert.rejects(replaceDocChunks(WARRANTY, [row(0, "a"), row(0, "b")]));
    assert.deepEqual(await getStoredChunks([WARRANTY]), old, "the DELETE was rolled back with the failed INSERT");
    await assert.rejects(replaceDocChunks(WARRANTY, [{ ...row(0, "a"), docId: FAQ }]), /does not belong/);
});

test("db: documents in the table but not in the manifest are reported as leftovers", async (t) => {
    mockEmbed(t);
    const text = "leftover chunk";
    await upsertChunks([{ id: chunkId(LEFTOVER, 0), docId: LEFTOVER, docTitle: "Old", page: null, section: null, sectionTitle: null, chunkIndex: 0, content: text, contentHash: contentHash(text), embedding: fakeVector(text) }]);
    const report = await ingest();
    assert.ok(report.leftovers.includes(LEFTOVER));
    assert.deepEqual(report.pruned, [], "nothing is deleted without --prune");
});

test("db: searchPolicies returns shaped results, best first, [] under the threshold, doc filter works", async (t) => {
    const calls = mockEmbed(t);
    await ingest();
    const target = (await prisma.documentChunk.findFirstOrThrow({ where: { docId: WARRANTY, section: "4.1" }, select: { content: true } })).content;

    const out = await searchPolicies({ query: target, topK: 3, minScore: 0, docIds: OURS });
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(calls.at(-1)!.config.taskType, "RETRIEVAL_QUERY", "questions use the query task type");
    assert.ok(out.results.length <= 3);
    assert.ok(target.length <= 500, "the query cap is 500 characters");
    assert.equal(out.results[0]!.section, "4.1", "exact text → that chunk first");
    assert.ok(Math.abs(out.results[0]!.score - 1) < 1e-4);
    for (let i = 1; i < out.results.length; i++) assert.ok(out.results[i - 1]!.score >= out.results[i]!.score, "best first");
    assert.deepEqual(Object.keys(out.results[0]!).sort(), ["content", "docId", "docTitle", "id", "page", "score", "section", "sectionTitle"], "no vector, no chunkIndex");
    assert.equal(out.results[0]!.page, 3);

    const none = await searchPolicies({ query: "a question nothing matches", minScore: 0.99, docIds: OURS });
    assert.deepEqual(none, { ok: true, results: [] }, "nothing relevant is a normal, empty result");

    const faqOnly = await searchPolicies({ query: target, topK: 10, minScore: 0, docIds: [FAQ] });
    assert.ok(faqOnly.ok && faqOnly.results.every((r) => r.docId === FAQ));
});
