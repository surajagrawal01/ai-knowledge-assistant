// npm run test:search   — NO database, NO network (Gemini is mocked where it would be called).
//
// Part 3's pure steps, each on tiny hand-written inputs, then the REAL knowledge-base files run
// through extract → clean → chunk (reading local files only), then searchPolicies' input
// validation and error handling, then the retrieval metrics.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ApiError } from "@google/genai";
import { ai } from "../../src/core/llm.js";
import {
    buildDocumentChunks,
    chunkClauses,
    chunkFaq,
    chunkId,
    chunkWarnings,
    contentHash,
    dropTitleBlock,
    fixCharacters,
    formatCitation,
    isSubheading,
    isUnchanged,
    joinLines,
    KNOWLEDGE_DOCUMENTS,
    labelChunks,
    packBlocks,
    parseHeading,
    rebuildZoneTable,
    removeRepeatedLines,
    searchPolicies,
    splitLines,
    type Block,
    type BuiltDocument,
    type ChunkInput,
    type Line,
    type StoredChunkInfo,
} from "../../src/modules/knowledge/index.js";
import { calibrationGap, casePasses, hitAtK, loadCases, mean, recallAtK, reciprocalRank, type RankedChunk } from "./retrieval/metrics.js";

const L = (text: string, page = 1): Line => ({ page, text, standalone: false });
const blk = (kind: Block["kind"], text: string, page = 1): Block => {
    const h = parseHeading(text);
    return { kind, page, text, section: h?.section ?? null, title: kind === "subheading" ? text : h?.title ?? null };
};

// ── ② cleaning ───────────────────────────────────────────────────────────────────────────

test("clean: fixCharacters repairs the NUL arrow, ligatures, mojibake ₹ and odd spaces", () => {
    assert.equal(fixCharacters("Settings \u0000 Devices \u0000 Trackpad"), "Settings → Devices → Trackpad");
    assert.equal(fixCharacters("ﬁve ﬂoors"), "five floors");
    assert.equal(fixCharacters("â‚¹49"), "₹49");
    assert.equal(fixCharacters("12 months​"), "12 months");
    assert.equal(fixCharacters("2–3 days, USB-C, ₹999"), "2–3 days, USB-C, ₹999", "valid text is untouched");
});

test("clean: headers and footers repeated on most pages are removed, page-number variants included", () => {
    const bodies = [["Refunds start after pickup.", "Cards get money back."], ["Returns need the box.", "Laptops have ten days."], ["Zones decide delivery.", "Delays add two days."]];
    const pages = [1, 2, 3].map((n) => ({
        page: n,
        // "§n Scope" sits at the top edge of every page and differs only by its number: it must survive.
        text: `§${n} Scope\n${bodies[n - 1]![0]}\nShared sentence that repeats in the middle.\n${bodies[n - 1]![1]}\nElectroNest · Internal\nConfidential · v2.1 · Page ${n} of 3`,
    }));
    const { lines, removed } = removeRepeatedLines(splitLines(pages));
    const texts = lines.map((l) => l.text);
    assert.ok(!texts.some((t) => t.includes("Confidential") || t.includes("ElectroNest · Internal")), "header/footer gone on every page");
    assert.equal(texts.filter((t) => t === "Shared sentence that repeats in the middle.").length, 3, "a repeated line in the MIDDLE of a page is content: kept");
    assert.deepEqual(texts.filter((t) => t.startsWith("§")), ["§1 Scope", "§2 Scope", "§3 Scope"], "headings are never noise");
    assert.deepEqual(removed, ["ElectroNest · Internal", "Confidential · v2.1 · Page 1 of 3"]);
    assert.ok(lines.every((l, i) => i === 0 || l.page >= lines[i - 1]!.page), "page numbers stay attached to lines");
});

test("clean: a one-page document only loses pure page-number lines", () => {
    const { lines } = removeRepeatedLines(splitLines([{ page: 1, text: "ElectroNest · Internal\nThe only page.\nPage 1 of 1" }]));
    assert.deepEqual(lines.map((l) => l.text), ["ElectroNest · Internal", "The only page."]);
});

test("clean: headings need § + number + Capitalised title; cross-references are not headings", () => {
    assert.deepEqual(parseHeading("§4.2 Exclusions: What the Warranty Does Not Cover"), { section: "4.2", title: "Exclusions: What the Warranty Does Not Cover" });
    assert.deepEqual(parseHeading("§10 Warranty and Support"), { section: "10", title: "Warranty and Support" });
    assert.equal(parseHeading("§8 explains what to do if you forget it."), null);   // real wrapped line in the manual
    assert.equal(parseHeading("§3.1 Coverage."), null);
    assert.equal(parseHeading("See §3.1 Coverage"), null);
});

test("clean: the title block before the first § heading is dropped", () => {
    const { lines, titleBlock } = dropTitleBlock([L("ElectroNest Warranty Policy"), L("Version 2.1 · Effective 1 April 2026"), L("§1 Scope"), L("Text.")]);
    assert.deepEqual(titleBlock, ["ElectroNest Warranty Policy", "Version 2.1 · Effective 1 April 2026"]);
    assert.equal(lines[0]!.text, "§1 Scope");
    assert.equal(dropTitleBlock([L("No headings here.")]).lines.length, 1, "no § heading: keep everything");
});

test("clean: the flattened zone table becomes one self-contained sentence per row", () => {
    const out = rebuildZoneTable([
        L("depend on the zone of the delivery address."),
        L("Zone Regions Delivery days Charge (orders up to"),
        L("₹999)"),
        L("A Metro cities (Mumbai, Delhi, Bengaluru…) 2–3 ₹49"),
        L("B Tier-2 cities (Jaipur, Lucknow, Kochi…) 4–5 ₹79"),
        L("C Remote areas (Gangtok, Leh, Port Blair…) 6–8 ₹99"),
        L("Delivery days are counted from the date the order is shipped."),
    ]);
    assert.deepEqual(out.map((l) => l.text), [
        "depend on the zone of the delivery address.",
        "Zone A (Metro cities: Mumbai, Delhi, Bengaluru…): delivery in 2–3 days, ₹49 shipping charge for orders up to ₹999.",
        "Zone B (Tier-2 cities: Jaipur, Lucknow, Kochi…): delivery in 4–5 days, ₹79 shipping charge for orders up to ₹999.",
        "Zone C (Remote areas: Gangtok, Leh, Port Blair…): delivery in 6–8 days, ₹99 shipping charge for orders up to ₹999.",
        "Delivery days are counted from the date the order is shipped.",
    ]);
    assert.ok(out.slice(1, 4).every((l) => l.standalone), "rows are never joined with neighbours");
    assert.equal(rebuildZoneTable([L("A Metro cities 2–3 ₹49")])[0]!.standalone, false, "one matching line is not a table");
});

test("clean: joinLines rebuilds paragraphs, list items, headings and sub-headings", () => {
    const blocks = joinLines([
        L("§3.1 Coverage Period and Covered Defects"),
        L("Laptops, phones and wearables are covered for 12 months from the delivery date. This includes the"),
        L("NestBook Air 14 and the manu-"),
        L("facturing defects of the Wi-"),
        L("Fi chip."),
        L("A second paragraph starts here."),
        L("• A quick-start card with the setup steps from §3"),
        L("Keep the original box and all its contents."),
        L("Resetting a forgotten password"),
        L("1. On the sign-in screen, select \"I forgot my password\" and follow the steps shown on the screen to"),
        L("the end."),
    ]);
    assert.deepEqual(blocks.map((b) => [b.kind, b.text]), [
        ["heading", "§3.1 Coverage Period and Covered Defects"],
        ["paragraph", "Laptops, phones and wearables are covered for 12 months from the delivery date. This includes the NestBook Air 14 and the manufacturing defects of the Wi-Fi chip."],
        ["paragraph", "A second paragraph starts here."],
        ["item", "• A quick-start card with the setup steps from §3"],
        ["paragraph", "Keep the original box and all its contents."],
        ["subheading", "Resetting a forgotten password"],
        ["item", "1. On the sign-in screen, select \"I forgot my password\" and follow the steps shown on the screen to the end."],
    ]);
});

test("clean: a short line is a sub-heading only after a finished line", () => {
    assert.equal(isSubheading("Battery care tips", "A full charge from empty takes about 2 hours."), true);
    assert.equal(isSubheading("NestBook Pro 16", "• Ports: 2 × USB-C, 3.5 mm headphone jack"), true);
    assert.equal(isSubheading("Wireless and NestBuds Pro", "Turn on Bluetooth in Settings → Devices → Bluetooth, then choose \"Add device\". The NestMouse"), false, "wrapped continuation");
    assert.equal(isSubheading("Each NestBook box contains:", "§2 What's in the Box"), false, "ends with ':' → sentence");
});

// ── ③ chunking ───────────────────────────────────────────────────────────────────────────

const clauses = { kind: "clauses" as const, maxChars: 1500 };

test("chunk: one chunk per clause, context prefix, heading-only parents skipped, start page kept", () => {
    const drafts = chunkClauses([
        blk("heading", "§3 Warranty Coverage", 2),
        blk("heading", "§3.1 Coverage Period", 2),
        blk("paragraph", "Laptops are covered for 12 months.", 2),
        blk("paragraph", "Audio is covered for 6 months.", 3),          // continues on the next page
        blk("heading", "§4.2 Exclusions", 3),
        blk("paragraph", "Liquid damage is not covered.", 3),
    ], "Warranty Policy", clauses);
    assert.deepEqual(drafts, [
        { page: 2, section: "3.1", sectionTitle: "Coverage Period", content: "Warranty Policy › §3.1 Coverage Period\nLaptops are covered for 12 months.\nAudio is covered for 6 months." },
        { page: 3, section: "4.2", sectionTitle: "Exclusions", content: "Warranty Policy › §4.2 Exclusions\nLiquid damage is not covered." },
    ]);
});

test("chunk: shipping zones become one chunk each; zones listed as bullets are left alone", () => {
    const drafts = chunkClauses([
        blk("heading", "§2.1 Delivery Zones"),
        blk("paragraph", "ElectroNest divides India into three delivery zones."),
        blk("paragraph", "Zone A (Metro cities: Mumbai…): delivery in 2–3 days, ₹49 shipping charge."),
        blk("paragraph", "Zone B (Tier-2 cities: Jaipur…): delivery in 4–5 days, ₹79 shipping charge."),
        blk("paragraph", "Zone A: orders to metro cities are delivered in 2–3 days."),
        blk("heading", "§3.1 When a Delivery Counts as Delayed", 2),
        blk("item", "• Zone A (metro cities): delayed after 5 days.", 2),
        blk("item", "• Zone B (tier-2 cities): delayed after 7 days.", 2),
    ], "Shipping Policy", { ...clauses, splitZones: true });
    assert.deepEqual(drafts.map((d) => d.sectionTitle), ["Delivery Zones", "Delivery Zones: Zone A", "Delivery Zones: Zone B", "When a Delivery Counts as Delayed"]);
    assert.equal(drafts[1]!.content, "Shipping Policy › §2.1 Delivery Zones › Zone A\nZone A (Metro cities: Mumbai…): delivery in 2–3 days, ₹49 shipping charge.\nZone A: orders to metro cities are delivered in 2–3 days.");
    assert.ok(drafts.every((d) => d.section !== null));
});

test("chunk: the manual is split at sub-headings; each part cites its own page", () => {
    const drafts = chunkClauses([
        blk("heading", "§8 Troubleshooting", 7),
        blk("subheading", "The NestBook won't turn on", 7),
        blk("item", "1. Connect the charger and wait 15 minutes.", 7),
        blk("subheading", "Resetting a forgotten password", 8),
        blk("item", "1. Select \"I forgot my password\".", 8),
    ], "NestBook Manual", { ...clauses, splitAtSubheadings: true });
    assert.deepEqual(drafts.map((d) => [d.page, d.section, d.sectionTitle]), [
        [7, "8", "Troubleshooting: The NestBook won't turn on"],
        [8, "8", "Troubleshooting: Resetting a forgotten password"],
    ]);
    assert.equal(drafts[1]!.content, "NestBook Manual › §8 Troubleshooting › Resetting a forgotten password\n1. Select \"I forgot my password\".");
});

test("chunk: packBlocks respects the cap and only overlaps SHORT blocks", () => {
    const p = (n: number, chars: number) => blk("paragraph", `${n}`.padEnd(chars, "x"));
    const short = packBlocks([p(1, 40), p(2, 40), p(3, 15), p(4, 40)], 100);
    assert.deepEqual(short.map((part) => part.map((b) => b.text[0])), [["1", "2", "3"], ["3", "4"]], "15-char block (≤ 20% of 100) is repeated");
    const long = packBlocks([p(1, 30), p(2, 60), p(3, 60)], 100);
    assert.deepEqual(long.map((part) => part.map((b) => b.text[0])), [["1", "2"], ["3"]], "a 60-char block is not repeated");
    assert.deepEqual(packBlocks([p(1, 500)], 100).length, 1, "an oversize single block becomes its own chunk (no loop)");
});

test("chunk: the FAQ gives one chunk per question with null page and section", () => {
    const drafts = chunkFaq("# ElectroNest Support FAQ\n\nIntro text.\n\n## Refunds\n\n### Can I cancel my order?\nYes, before shipping.\nAfter shipping, return it.\n\n### Empty question?\n\n## Shipping\n### How long to Jaipur?\n4–5 days.\n", "FAQ");
    assert.deepEqual(drafts, [
        { page: null, section: null, sectionTitle: "Can I cancel my order?", content: "FAQ › Refunds › Can I cancel my order?\nYes, before shipping.\nAfter shipping, return it." },
        { page: null, section: null, sectionTitle: "How long to Jaipur?", content: "FAQ › Shipping › How long to Jaipur?\n4–5 days." },
    ]);
});

test("chunk: size warnings flag tiny, huge and too-few chunks", () => {
    const w = chunkWarnings([{ page: 1, section: "1", sectionTitle: "A", content: "too short" }], clauses);
    assert.equal(w.length, 2);
    assert.match(w[0]!, /only 1 chunk/);
    assert.match(w[1]!, /tiny/);
    assert.match(chunkWarnings([{ page: 1, section: "1", sectionTitle: "A", content: "x".repeat(3000) }, { page: 1, section: "2", sectionTitle: "B", content: "y".repeat(200) }], clauses)[0]!, /huge/);
});

// ── ④ labelling + change detection ───────────────────────────────────────────────────────

test("pipeline: labelChunks numbers chunks; isUnchanged spots content, metadata and count changes", () => {
    const doc = KNOWLEDGE_DOCUMENTS.find((d) => d.docId === "warranty-policy")!;
    const chunks = labelChunks(doc, [
        { page: 2, section: "3.1", sectionTitle: "Coverage", content: "Warranty Policy › §3.1 Coverage\n12 months." },
        { page: 3, section: "4.2", sectionTitle: "Exclusions", content: "Warranty Policy › §4.2 Exclusions\nNo liquid damage." },
    ]);
    assert.deepEqual(chunks.map((c) => [c.docId, c.docTitle, c.chunkIndex]), [["warranty-policy", "Warranty Policy", 0], ["warranty-policy", "Warranty Policy", 1]]);
    const stored = (cs: ChunkInput[]): StoredChunkInfo[] =>
        cs.map(({ content, ...meta }) => ({ ...meta, id: chunkId(meta.docId, meta.chunkIndex), contentHash: contentHash(content) }));
    assert.equal(isUnchanged(stored(chunks), chunks), true);
    assert.equal(isUnchanged(stored(chunks), [chunks[0]!, { ...chunks[1]!, content: chunks[1]!.content + " Edited." }]), false, "content");
    assert.equal(isUnchanged(stored(chunks), [chunks[0]!, { ...chunks[1]!, page: 4 }]), false, "metadata");
    assert.equal(isUnchanged(stored(chunks), [chunks[0]!]), false, "a chunk disappeared");
    assert.equal(isUnchanged([], chunks), false, "never ingested");
});

// ── the real knowledge base (local files only) ───────────────────────────────────────────

let builtCache: Map<string, BuiltDocument> | null = null;
async function built(): Promise<Map<string, BuiltDocument>> {
    if (!builtCache) {
        builtCache = new Map();
        for (const doc of KNOWLEDGE_DOCUMENTS) builtCache.set(doc.docId, await buildDocumentChunks(doc));
    }
    return builtCache;
}
async function chunkOf(docId: string, pick: (c: ChunkInput) => boolean): Promise<ChunkInput> {
    const c = (await built()).get(docId)!.chunks.find(pick);
    assert.ok(c, `no matching chunk in ${docId}`);
    return c;
}

test("real docs: every document builds cleanly, with sane counts and no noise left", async () => {
    const all = [...(await built()).values()];
    const total = all.reduce((n, b) => n + b.chunks.length, 0);
    assert.ok(total >= 50 && total <= 150, `total chunks ${total}: a few dozen to a few hundred is normal (04 §8)`);
    for (const b of all) {
        assert.deepEqual(b.warnings, [], `${b.doc.docId} warnings`);
        assert.ok(b.chunks.length >= 5, `${b.doc.docId} has ${b.chunks.length} chunks`);
        for (const c of b.chunks) {
            assert.ok(c.content.startsWith(`${b.doc.docTitle} › `), `${c.docId}#${c.chunkIndex} has the context prefix`);
            assert.ok(!/Customer Policies · Internal|Confidential ·|Page \d+ of \d+|Version 2\.1/.test(c.content), `${c.docId}#${c.chunkIndex} still contains header/footer text`);
            assert.ok(!/[\u0000-\u0008]/.test(c.content), `${c.docId}#${c.chunkIndex} has control characters`);
            assert.ok(!/§\d+(\.\d+)? [A-Z][^\n]*\n[\s\S]*\n§\d+(\.\d+)? [A-Z]/.test(c.content.split("\n").slice(1).join("\n")), `${c.docId}#${c.chunkIndex} holds two § headings`);
        }
    }
    assert.equal((await built()).get("faq")!.chunks.length, 18);
    assert.equal((await built()).get("faq")!.chunks.every((c) => c.page === null && c.section === null), true);
});

test("real docs: citations point at the right page and section", async () => {
    const w31 = await chunkOf("warranty-policy", (c) => c.section === "3.1");
    assert.equal(w31.page, 2);
    assert.match(w31.content, /covered for 12 months from the delivery date/);
    const w42 = await chunkOf("warranty-policy", (c) => c.section === "4.2");
    assert.equal(w42.page, 3);
    assert.match(w42.content, /does not cover physical damage, liquid damage, or unauthorised repair/);
    // Sections that cross a page break store their START page (05 §4) and keep the text from both pages.
    const r6 = await chunkOf("refund-policy", (c) => c.section === "6");
    assert.equal(r6.page, 3);
    assert.match(r6.content, /This is called a failed payment\.\nWhen a UPI or card payment fails/, "p.3 and p.4 text in one chunk");
    const ret23 = await chunkOf("return-policy", (c) => c.section === "2.3");
    assert.equal(ret23.page, 1);
    assert.match(ret23.content, /checks the condition of the item at pickup/);
    const pw = await chunkOf("nestbook-manual", (c) => c.sectionTitle === "Troubleshooting: Resetting a forgotten password");
    assert.deepEqual([pw.page, pw.section], [8, "8"]);
    assert.match((await chunkOf("nestbook-manual", (c) => c.sectionTitle === "Ports and Connectivity: Bluetooth")).content, /Settings → Devices → Bluetooth/);
});

test("real docs: each zone is its own chunk, with the rebuilt table row", async () => {
    const zoneB = await chunkOf("shipping-policy", (c) => c.sectionTitle?.endsWith("Zone B") ?? false);
    assert.equal(zoneB.section, "2.1");
    assert.match(zoneB.content, /Zone B \(Tier-2 cities: Jaipur, Lucknow, Kochi…\): delivery in 4–5 days, ₹79 shipping charge for orders up to ₹999\./);
    assert.ok(!/Zone A|Zone C/.test(zoneB.content), "no other zone's numbers in the zone B chunk");
});

test("real docs: every FACTS.md number sits in its owning section (one fact, one home)", async () => {
    const owners: [string, string, RegExp][] = [
        ["return-policy", "2.1", /7-day return window/],
        ["return-policy", "2.2", /10-day return window/],
        ["return-policy", "3.1", /within 48 hours of delivery, with photos/],
        ["return-policy", "3.2", /replacement of the same product or a full refund/],
        ["refund-policy", "2", /within 5–7 business days after the return is picked up/],
        ["refund-policy", "3.2", /cancels the EMI plan/],
        ["refund-policy", "3.3", /bank transfer only/],
        ["refund-policy", "4", /can never be refunded again/],
        ["refund-policy", "5", /free of charge at any time before it is shipped/],
        ["shipping-policy", "2.2", /free on orders above ₹999/],
        ["shipping-policy", "3.1", /Zone B \(tier-2 cities\): delayed after 7 days/],
        ["shipping-policy", "3.2", /For premium customers, a delay ticket has high priority/],
        ["warranty-policy", "4.1", /escalated to a human supervisor immediately/],
    ];
    for (const [docId, section, fact] of owners) {
        const c = await chunkOf(docId, (x) => x.section === section);
        assert.match(c.content, fact, `${docId} §${section}`);
    }
});

test("real docs: the prompt-injection fixture is never part of the manifest", () => {
    assert.ok(!KNOWLEDGE_DOCUMENTS.some((d) => d.file.includes("fixtures") || d.file.includes("injection")));
});

// ── searchPolicies (Gemini mocked, no DB reached) ────────────────────────────────────────

function forbidEmbedCalls(t: TestContext) {
    const calls: unknown[] = [];
    t.mock.method(ai.models, "embedContent", (async (params: unknown) => {
        calls.push(params);
        throw new Error("embedContent must not be called");
    }) as never);
    return calls;
}

test("searchPolicies: bad input → INVALID_INPUT, and no embed call is made", async (t) => {
    const calls = forbidEmbedCalls(t);
    for (const input of [
        { query: "   " },
        { query: "x".repeat(501) },
        { query: "refund", topK: 11 },
        { query: "refund", minScore: 1.5 },
        { query: "refund", docIds: ["Warranty Policy"] },
    ]) {
        const out = await searchPolicies(input);
        assert.equal(out.ok, false, JSON.stringify(input).slice(0, 60));
        if (!out.ok) assert.equal(out.code, "INVALID_INPUT");
    }
    assert.equal(calls.length, 0);
});

test("searchPolicies: an embedding failure comes back as SEARCH_FAILED (errors as data, never thrown)", async (t) => {
    t.mock.method(ai.models, "embedContent", (async () => {
        throw new ApiError({ message: "API key not valid", status: 400 });
    }) as never);
    t.mock.method(console, "error", () => { });
    const out = await searchPolicies({ query: "Is liquid damage covered?" });
    assert.deepEqual(out, { ok: false, code: "SEARCH_FAILED", message: "Policy search is unavailable right now. Try again later." });
});

test("searchPolicies: formatCitation builds citations from metadata only", () => {
    assert.equal(formatCitation({ docTitle: "Warranty Policy", page: 3, section: "4.2", sectionTitle: "Exclusions" }), "Warranty Policy, p.3, §4.2 (Exclusions)");
    assert.equal(formatCitation({ docTitle: "FAQ", page: null, section: null, sectionTitle: "Can I cancel my order?" }), 'FAQ, "Can I cancel my order?"');
    assert.equal(formatCitation({ docTitle: "Shipping Policy", page: 1, section: "2.2", sectionTitle: null }), "Shipping Policy, p.1, §2.2");
});

// ── retrieval metrics (08-evaluating-retrieval.md §3) ────────────────────────────────────

const R = (docId: string, section: string | null, sectionTitle: string | null = null): RankedChunk => ({ docId, section, sectionTitle });

test("metrics: the worked example from 08 §3 gives hit@5 0.67, recall@5 0.67, MRR 0.50", () => {
    const W = "warranty-policy", Ref = "refund-policy", Ret = "return-policy", Man = "nestbook-manual";
    const kr01 = { e: [{ doc_id: W, section: "3.1" }, { doc_id: W, section: "4.2" }], r: [R(W, "3.1"), R(W, "4.2"), R(Man, "6"), R(W, "3.2"), R(Ret, "2.2")] };
    const kr04 = { e: [{ doc_id: Ref, section: "3.3" }], r: [R(Ret, "5"), R(Ref, "3.3"), R(Ref, "2"), R("faq", null, "x"), R(Ret, "1")] };
    const kr09 = { e: [{ doc_id: Man, section: "8" }], r: [R(Man, "3"), R("faq", null, "y"), R(Man, "6"), R(W, "3.2"), R(Ret, "2.2")] };
    const cases = [kr01, kr04, kr09];
    assert.equal(mean(cases.map((c) => hitAtK(c.e, c.r, 5))).toFixed(2), "0.67");
    assert.equal(mean(cases.map((c) => recallAtK(c.e, c.r, 5))).toFixed(2), "0.67");
    assert.equal(mean(cases.map((c) => reciprocalRank(c.e, c.r))).toFixed(2), "0.50");
    // Revision question 3: expected chunks at rank 3 and 7 → hit@5 1, recall@5 0.5, RR 1/3.
    const e2 = [{ doc_id: W, section: "a" }, { doc_id: W, section: "b" }];
    const r2 = [R(W, "x"), R(W, "y"), R(W, "a"), R(W, "z"), R(W, "w"), R(W, "v"), R(W, "b")];
    assert.deepEqual([hitAtK(e2, r2, 5), recallAtK(e2, r2, 5), reciprocalRank(e2, r2)], [1, 0.5, 1 / 3]);
});

test("metrics: pass rules, FAQ matching by question, calibration gap", () => {
    const oos = { id: "KR99", type: "out-of-scope" as const, question: "fridge?", expected: [] };
    assert.equal(casePasses(oos, []), true);
    assert.equal(casePasses(oos, [R("faq", null, "anything")]), false, "anything above the threshold fails an out-of-scope case");
    const faqCase = { id: "KR98", type: "manual-faq" as const, question: "premium?", expected: [{ doc_id: "faq", question: "Do premium customers get different policies?" }] };
    assert.equal(casePasses(faqCase, [R("faq", null, "Do premium customers get different policies?")]), true);
    const gap = calibrationGap([
        { inScope: true, rightChunkScore: 0.7, bestScore: 0.8 },
        { inScope: true, rightChunkScore: 0.66, bestScore: 0.7 },
        { inScope: false, rightChunkScore: null, bestScore: 0.62 },
    ]);
    assert.deepEqual([gap.lowestRight, gap.highestOutOfScope, gap.gap?.toFixed(2), gap.midpoint?.toFixed(2)], [0.66, 0.62, "0.04", "0.64"]);
});

test("metrics: knowledge-eval-cases.json is valid and balanced", () => {
    const { retrieval, passBar } = loadCases();
    assert.equal(retrieval.length, 20);
    assert.equal(retrieval.filter((c) => c.expected.length === 0).length, 3, "three out-of-scope cases");
    assert.deepEqual(passBar, { minPassed: 18, outOfScopeMustAllPass: true, k: 5 });
    const docIds = new Set(KNOWLEDGE_DOCUMENTS.map((d) => d.docId));
    for (const c of retrieval) for (const e of c.expected) assert.ok(docIds.has(e.doc_id), `${c.id}: unknown doc ${e.doc_id}`);
});

test("metrics: every expected section really exists in the chunks ingest builds", async () => {
    const chunks = [...(await built()).values()].flatMap((b) => b.chunks);
    for (const c of loadCases().retrieval) {
        for (const e of c.expected) {
            const found = chunks.some((ch) => ch.docId === e.doc_id && ("section" in e ? ch.section === e.section : ch.sectionTitle === e.question));
            assert.ok(found, `${c.id}: expected ${JSON.stringify(e)} matches no chunk (typo, or chunking changed?)`);
        }
    }
});
