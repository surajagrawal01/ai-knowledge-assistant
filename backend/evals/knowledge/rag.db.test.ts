// npm run test:rag:db   — REAL database (DATABASE_URL) + the REAL Express app, NO API call
// (Gemini's embed and generate are both mocked). Needs the Part 2 migration applied.
//
// Proves the HTTP contract of POST /api/knowledge/ask (08-how-it-connects.md §3) end to end:
//   request → route (Zod, 400) → askKnowledge → searchPolicies → pgvector SQL → prompt → model
//   → citation check → response built from the DB rows' metadata
// Uses its own chunks (docIds "test-rag-*") with fake vectors, so it never touches the real
// chunks and needs no ingest. Cleans them before and after.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import { ApiError } from "@google/genai";
import { z } from "zod";
import { app } from "../../src/app.js";
import { ai, EMBEDDING_DIMENSIONS } from "../../src/core/llm.js";
import { prisma } from "../../src/core/prisma.js";
import { normalize, type Vector } from "../../src/core/vector.js";
import { CitationSchema, RagSourceSchema, storeChunks, type ChunkInput } from "../../src/modules/knowledge/index.js";

const PREFIX = "test-rag-";
const CHUNKS: ChunkInput[] = [
    { docId: `${PREFIX}warranty`, docTitle: "Warranty Policy", page: 2, section: "3.1", sectionTitle: "Coverage Period", chunkIndex: 0, content: "Warranty Policy › §3.1 Coverage Period\nLaptops are covered for 12 months, including the battery." },
    { docId: `${PREFIX}warranty`, docTitle: "Warranty Policy", page: 3, section: "4.2", sectionTitle: "Exclusions", chunkIndex: 1, content: "Warranty Policy › §4.2 Exclusions\nPhysical damage and liquid damage are not covered." },
    { docId: `${PREFIX}faq`, docTitle: "FAQ", page: null, section: null, sectionTitle: "Can I cancel my order?", chunkIndex: 0, content: "FAQ › Can I cancel my order?\nYes, for free before it ships." },
];

// Same fake embedding as Part 3's DB test: same text → same unit vector, different texts → unrelated.
function fakeVector(text: string): Vector {
    const seed = createHash("sha256").update(text).digest().readUInt32BE(0);
    return normalize(Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => Math.sin(seed * 0.001 + i * 1.37 + (seed % 97) * i * 0.01)));
}

// The test question's vector is the average of the two warranty chunks: each scores ≈ 0.71
// (above minScore 0.65), the FAQ chunk and every real chunk score ≈ 0 (below it).
const ON_TOPIC = "Is a laptop with a dead battery covered after 8 months?";
const OFF_TOPIC = "Do we sell refrigerators?";
const queryVectors: Record<string, Vector> = {
    [ON_TOPIC]: normalize(fakeVector(CHUNKS[0]!.content).map((v, i) => v + fakeVector(CHUNKS[1]!.content)[i]!)),
};

type EmbedParams = { contents: string[]; config: { taskType: string } };

function mockGemini(t: TestContext, answers: unknown[], opts: { embedFails?: boolean } = {}) {
    const embeds: EmbedParams[] = [];
    const generates: { contents: string }[] = [];
    t.mock.method(ai.models, "embedContent", (async (params: EmbedParams) => {
        embeds.push(params);
        if (opts.embedFails) throw new ApiError({ message: "API key not valid", status: 400 });
        return { embeddings: params.contents.map((text) => ({ values: queryVectors[text] ?? fakeVector(text) })) };
    }) as never);
    t.mock.method(ai.models, "generateContent", (async (params: { contents: string }) => {
        generates.push(params);
        const next = answers[generates.length - 1];
        if (next === undefined) throw new Error("unexpected generateContent call");
        return { text: JSON.stringify(next), candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 40 } };
    }) as never);
    t.mock.method(console, "log", () => { });
    t.mock.method(console, "warn", () => { });
    t.mock.method(console, "error", () => { });
    return { embeds, generates };
}

let server: Server;
let base = "";

async function post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function clean() {
    await prisma.documentChunk.deleteMany({ where: { docId: { startsWith: PREFIX } } });
}

before(async () => {
    await clean();
    // Store the test chunks with fake vectors (storeChunks embeds them: mock it just for this).
    const original = ai.models.embedContent;
    ai.models.embedContent = (async (params: EmbedParams) => ({ embeddings: params.contents.map((t) => ({ values: fakeVector(t) })) })) as never;
    const log = console.log;
    console.log = () => { };
    try {
        await storeChunks(CHUNKS);
    } finally {
        ai.models.embedContent = original;
        console.log = log;
    }
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await clean();
    await prisma.$disconnect();
});

test("db+http: a cited answer, with citations and sources built from the stored rows", async (t) => {
    const { embeds, generates } = mockGemini(t, [
        { found: true, answer: "Yes, laptops are covered for 12 months including the battery [S1]. Liquid damage is not covered [S2].", citations: ["S1", "S2"] },
    ]);
    const { status, json } = await post("/api/knowledge/ask", { question: `  ${ON_TOPIC}  ` });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(json).sort(), ["answer", "citations", "found", "ok", "sources", "stats"]);
    assert.equal(json.ok, true);
    assert.equal(json.found, true);

    assert.equal(embeds.length, 1);
    assert.equal(embeds[0]!.config.taskType, "RETRIEVAL_QUERY");
    assert.deepEqual(embeds[0]!.contents, [ON_TOPIC], "the route trimmed the question");
    assert.equal(generates.length, 1);

    const sources = z.array(RagSourceSchema).parse(json.sources);
    // Only our two warranty chunks pass the threshold: the FAQ chunk and all real chunks don't.
    assert.deepEqual(sources.map((s) => s.sourceId), ["S1", "S2"]);
    assert.deepEqual(sources.map((s) => s.chunkId).sort(), [`${PREFIX}warranty#000`, `${PREFIX}warranty#001`]);
    assert.ok(sources.every((s) => s.cited));
    assert.ok(sources.every((s) => s.score >= 0.65 && s.score < 0.8), "≈ 0.71 each");
    assert.ok(sources[0]!.score >= sources[1]!.score, "best first");
    assert.ok(sources.every((s) => s.docId === `${PREFIX}warranty`));

    const citations = z.array(CitationSchema).parse(json.citations);
    const byChunk = new Map(citations.map((c) => [c.chunkId, c]));
    assert.deepEqual(byChunk.get(`${PREFIX}warranty#000`), {
        sourceId: sources.find((s) => s.chunkId === `${PREFIX}warranty#000`)!.sourceId,
        chunkId: `${PREFIX}warranty#000`, docTitle: "Warranty Policy", page: 2, section: "3.1", sectionTitle: "Coverage Period",
        label: "Warranty Policy, p.2, §3.1 (Coverage Period)",
    });
    assert.equal(byChunk.get(`${PREFIX}warranty#001`)!.label, "Warranty Policy, p.3, §4.2 (Exclusions)");
    // The prompt the model got held exactly these two sources, from the DB rows.
    assert.match(generates[0]!.contents, /Laptops are covered for 12 months, including the battery\./);
    assert.ok(!generates[0]!.contents.includes("Can I cancel my order?"));
});

test("db+http: nothing above the threshold → 200 found:false, and the model is never called", async (t) => {
    const { embeds, generates } = mockGemini(t, []);
    const { status, json } = await post("/api/knowledge/ask", { question: OFF_TOPIC });
    assert.equal(status, 200);
    assert.equal(embeds.length, 1);
    assert.equal(generates.length, 0);
    assert.deepEqual({ ok: json.ok, found: json.found, answer: json.answer, citations: json.citations, sources: json.sources }, { ok: true, found: false, answer: null, citations: [], sources: [] });
    assert.equal((json.stats as { refusedBy: string }).refusedBy, "threshold");
});

test("db+http: a bad request is a 400 with the Zod issues, and nothing is called", async (t) => {
    const { embeds, generates } = mockGemini(t, []);
    for (const body of [{ question: "" }, { question: "hi" }, { question: 42 }, {}, { question: "x".repeat(501) }]) {
        const { status, json } = await post("/api/knowledge/ask", body);
        assert.equal(status, 400, JSON.stringify(body).slice(0, 40));
        assert.ok(Array.isArray(json.error));
    }
    assert.equal(embeds.length + generates.length, 0);
});

test("db+http: embedding API down → 200 { ok: false, code: SEARCH_FAILED } (rule 33), no generate call", async (t) => {
    const { generates } = mockGemini(t, [], { embedFails: true });
    const { status, json } = await post("/api/knowledge/ask", { question: ON_TOPIC });
    assert.equal(status, 200);
    assert.deepEqual(json, { ok: false, code: "SEARCH_FAILED", message: "Policy search is unavailable right now. Try again later." });
    assert.equal(generates.length, 0);
});

test("db+http: an invented citation never reaches the client", async (t) => {
    mockGemini(t, [{ found: true, answer: "Covered for 12 months [S1][S4].", citations: ["S1", "S4"] }]);
    const { json } = await post("/api/knowledge/ask", { question: ON_TOPIC });
    assert.equal(json.answer, "Covered for 12 months [S1].");
    assert.deepEqual((json.citations as { sourceId: string }[]).map((c) => c.sourceId), ["S1"]);
    assert.deepEqual((json.stats as { droppedCitations: string[] }).droppedCitations, ["S4"]);
});

test("db+http: Part 3's /api/knowledge/search still works next to /ask (rule 12)", async (t) => {
    mockGemini(t, []);
    const { status, json } = await post("/api/knowledge/search", { query: ON_TOPIC, topK: 3 });
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.deepEqual((json.results as { id: string }[]).map((r) => r.id).sort(), [`${PREFIX}warranty#000`, `${PREFIX}warranty#001`]);
});
