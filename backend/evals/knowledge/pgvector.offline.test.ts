// npm run test:pgvector   — no API call, no DB, no cost.
// (.env must exist because core/env.ts validates it on import, but nothing connects.)
//
// Tests the deterministic parts of Part 2:
//   - toVectorLiteral: the format pgvector reads, and the checks that run before any SQL
//   - chunkId / contentHash: stable ids and hashes (what makes re-ingest idempotent)
//   - Zod schemas: what a chunk and search options may look like
//   - buildSearchQuery: parameterised, ORDER BY the distance expression, threshold + filter in place
//   - the sample chunks and eval cases are valid
// The real database: npm run test:pgvector:db · the real model: npm run eval:pgvector
import assert from "node:assert/strict";
import { test } from "node:test";
import { EMBEDDING_DIMENSIONS } from "../../src/core/llm.js";
import { normalize } from "../../src/core/vector.js";
import {
    buildSearchQuery,
    chunkId,
    ChunkInputSchema,
    contentHash,
    DEFAULT_MIN_SCORE,
    DEFAULT_TOP_K,
    SearchOptionsSchema,
    toVectorLiteral,
} from "../../src/modules/knowledge/index.js";
import { labelsById, loadCases, loadSampleChunks } from "./pgvector/sample.js";

const unit = (seed: number, dims = EMBEDDING_DIMENSIONS) =>
    normalize(Array.from({ length: dims }, (_, i) => Math.sin(seed * 17 + i) + 0.01));

const validChunk = {
    docId: "warranty-policy",
    docTitle: "Warranty Policy",
    page: 2,
    section: "3.1",
    sectionTitle: "Coverage Period and Covered Defects",
    chunkIndex: 3,
    content: "Laptops, phones and wearables are covered for 12 months.",
};

// ── toVectorLiteral ────────────────────────────────────────────────────

test("toVectorLiteral: '[a,b,...]' with exactly 768 numbers that parse back to the same vector", () => {
    const v = unit(1);
    const literal = toVectorLiteral(v);
    assert.ok(literal.startsWith("[") && literal.endsWith("]"));
    assert.ok(!literal.includes(" "), "pgvector's text format has no spaces");
    const parsed = literal.slice(1, -1).split(",").map(Number);
    assert.equal(parsed.length, EMBEDDING_DIMENSIONS);
    assert.deepEqual(parsed, v, "full precision: JS number → string → number is lossless");
});

test("toVectorLiteral: refuses wrong dimensions, NaN and unnormalised vectors before any SQL runs", () => {
    assert.throws(() => toVectorLiteral(unit(1, 3072)), /expected 768 dimensions, got 3072/);
    assert.throws(() => toVectorLiteral(unit(1, 3)), /expected 768 dimensions, got 3/);
    const withNaN = unit(2);
    withNaN[10] = Number.NaN;
    assert.throws(() => toVectorLiteral(withNaN), /NaN or Infinity/);
    const tooLong = unit(3).map((x) => x * 2);
    assert.throws(() => toVectorLiteral(tooLong), /not normalised/);
});

// ── ids and hashes ─────────────────────────────────────────────────────

test("chunkId: docId#NNN, stable and sortable", () => {
    assert.equal(chunkId("shipping-policy", 4), "shipping-policy#004");
    assert.equal(chunkId("faq", 0), "faq#000");
    assert.equal(chunkId("nestbook-manual", 1234), "nestbook-manual#1234");
});

test("contentHash: same text → same hash; any change → different hash", () => {
    const a = contentHash("Zone B is late after 7 days.");
    assert.match(a, /^sha256:[0-9a-f]{64}$/);
    assert.equal(contentHash("Zone B is late after 7 days."), a);
    assert.notEqual(contentHash("Zone B is late after 8 days."), a);
    assert.notEqual(contentHash("Zone B is late after 7 days. "), a, "whitespace counts: it was embedded");
});

// ── schemas ────────────────────────────────────────────────────────────

test("ChunkInputSchema: accepts a real chunk, a page-less FAQ chunk, and rejects bad ones", () => {
    assert.ok(ChunkInputSchema.safeParse(validChunk).success);
    assert.ok(ChunkInputSchema.safeParse({ ...validChunk, docId: "faq", page: null, section: null, sectionTitle: null }).success);

    const bad: [string, object][] = [
        ["docId with a space", { docId: "warranty policy" }],
        ["docId with #", { docId: "warranty#1" }],
        ["uppercase docId", { docId: "Warranty-Policy" }],
        ["blank content", { content: "   " }],
        ["page 0", { page: 0 }],
        ["negative chunkIndex", { chunkIndex: -1 }],
        ["fractional chunkIndex", { chunkIndex: 1.5 }],
        ["blank section", { section: " " }],
    ];
    for (const [name, patch] of bad) {
        assert.equal(ChunkInputSchema.safeParse({ ...validChunk, ...patch }).success, false, name);
    }
});

test("SearchOptionsSchema: defaults topK 5 and the placeholder minScore; bounds enforced", () => {
    assert.deepEqual(SearchOptionsSchema.parse({}), { topK: DEFAULT_TOP_K, minScore: DEFAULT_MIN_SCORE });
    assert.equal(DEFAULT_TOP_K, 5);
    assert.equal(SearchOptionsSchema.safeParse({ topK: 0 }).success, false);
    assert.equal(SearchOptionsSchema.safeParse({ topK: 21 }).success, false);
    assert.equal(SearchOptionsSchema.safeParse({ minScore: 1.5 }).success, false);
    assert.equal(SearchOptionsSchema.safeParse({ docIds: [] }).success, false, "an empty filter would match nothing");
    assert.ok(SearchOptionsSchema.safeParse({ minScore: -1 }).success, "-1 = threshold off");
});

// ── the search SQL ─────────────────────────────────────────────────────

test("buildSearchQuery: every value is a parameter, never concatenated into the SQL", () => {
    const q = unit(5);
    const sql = buildSearchQuery(q, { topK: 3, minScore: 0.6, docIds: ["warranty-policy"] });
    const literal = toVectorLiteral(q);
    assert.ok(!sql.text.includes(literal.slice(0, 30)), "the vector must not appear in the SQL text");
    assert.ok(!sql.text.includes("warranty-policy"), "the docId must not appear in the SQL text");
    assert.ok(sql.values.includes(literal));
    assert.ok(sql.values.includes(0.6));
    assert.ok(sql.values.includes(3));
    assert.ok(sql.values.some((v) => Array.isArray(v) && v[0] === "warranty-policy"));
});

test("buildSearchQuery: ORDER BY the distance expression + LIMIT + threshold; filter only when asked", () => {
    const sql = buildSearchQuery(unit(6), { topK: 5, minScore: 0.65 }).text.replace(/\s+/g, " ");
    assert.match(sql, /ORDER BY embedding <=> \$\d+::vector LIMIT \$\d+/, "index-friendly ORDER BY (04 §6)");
    assert.doesNotMatch(sql, /ORDER BY score/);
    assert.match(sql, /1 - \(embedding <=> \$\d+::vector\) >= \$\d+/, "threshold on similarity");
    assert.match(sql, /1 - \(embedding <=> \$\d+::vector\) AS score/);
    assert.doesNotMatch(sql, /ANY\(/, "no doc filter unless docIds is given");
    for (const col of ['"docId"', '"docTitle"', "page", "section", '"sectionTitle"', '"chunkIndex"', "content"]) {
        assert.ok(sql.includes(col), `returns ${col} (contract item 6)`);
    }
});

test("buildSearchQuery: refuses a wrong-sized query vector (different model/config)", () => {
    assert.throws(() => buildSearchQuery(unit(7, 3072), { topK: 5, minScore: 0.5 }), /expected 768/);
});

// ── sample data + cases ────────────────────────────────────────────────

test("sample chunks and eval cases are valid and consistent", () => {
    const chunks = loadSampleChunks();
    assert.ok(chunks.length >= 5 && chunks.length <= 10, "Done when: 5–10 hand-written chunks");
    const cases = loadCases(chunks); // throws on an unknown key / docId
    assert.ok(cases.top.filter((c) => c.level === "core").length >= 6);
    const ids = [...labelsById(chunks).keys()];
    assert.equal(new Set(ids).size, ids.length, "each (docId, chunkIndex) appears once");
});
