# knowledge (Mini 2)

**What it does:** turns the six ElectroNest documents into labelled chunks with vectors (ingest), for any question returns the few chunks that answer it, with their citation fields, or nothing at all (search), and turns those chunks into a short answer that cites them, or says "I couldn't find this in our policies." (RAG).
**Concepts:** vector storage + similarity search (Part 2, pgvector) · PDF extraction, cleaning, chunking, metadata, threshold tuning, retrieval evals (Part 3, semantic search) · grounded prompt, citations by source id, citation checks, "I don't know" in code and in the model, prompt injection in documents, answer evals (Part 4, RAG).

```
INGEST (npm run kb:ingest, offline)
knowledge-base/*.pdf, faq.md → extract → clean → chunk → label → validate → [unchanged? stop] → embed(RETRIEVAL_DOCUMENT) → replace rows (1 transaction)

QUERY (every request)
searchPolicies({ query }) → validate → embed(RETRIEVAL_QUERY) → ORDER BY embedding <=> q LIMIT 5, score ≥ 0.65 → { ok: true, results }

ASK (every question, Part 4)
askKnowledge(question) → validate → searchPolicies → [0 results? → found:false, NO LLM call]
  → prepareSources (best first, dedupe, S1…Sn) → grounded prompt → generateStructured(RagAnswerSchema)
  → checkAnswer (drop invented ids; found:true needs a real citation, else 1 retry → found:false)
  → { ok, found, answer, citations[], sources[], stats }   (citations + sources built from chunk metadata)
```

## Files

| File | Job |
|---|---|
| `knowledge.schema.ts` | Zod: `ChunkInput`, `SearchOptions`, `ChunkHit` (Part 2); `SearchPoliciesInput`, `PolicyResult`, `SearchPoliciesOutput` (Part 3). `DEFAULT_MIN_SCORE = 0.65`, calibrated |
| `chunk-store.ts` | **The only file with vector SQL.** Upsert, search (Part 2); `replaceDocChunks` (delete + insert in one transaction), `listStoredDocuments` (Part 3) |
| `knowledge.service.ts` | `storeChunks`, `searchKnowledge` (Part 2); `searchPolicies`, `formatCitation` (Part 3) |
| `knowledge.routes.ts` | `POST /api/knowledge/search` (Part 3) and `POST /api/knowledge/ask` (Part 4). Thin: Zod → service |
| `rag.schema.ts` | Part 4 Zod: `AskRequest` (3–500 chars), `RagAnswer` (what the model returns), `Citation`, `RagSource`, `AskResponse`. `NOT_FOUND_MESSAGE`, `MAX_SOURCES = 6` |
| `rag.prompt.ts` | Part 4 prompt text only: `RAG_SYSTEM_PROMPT` (9 rules), `buildRagUserMessage` (escaped `<source>` blocks + `<question>`), `groundingRetryFeedback` |
| `rag.service.ts` | Part 4 flow: `askKnowledge` → `answerFromSources`; pure steps `prepareSources`, `extractMarkers`, `stripMarkers`, `checkAnswer` |
| `ingest/manifest.ts` | The six documents and how each is chunked. `fixtures/` is never listed |
| `ingest/extract.ts` | PDF → text **per page** (unpdf); empty-page detection; read Markdown |
| `ingest/clean.ts` | Pure: character fixes, header/footer removal, title block, zone-table rebuild, line joining → blocks |
| `ingest/chunk.ts` | Pure: clauses, zones, manual sub-headings, FAQ Q&A, overlap packing, size warnings |
| `ingest/pipeline.ts` | `buildDocumentChunks` (steps ①–⑤, no network/DB), `isUnchanged`, `ingestKnowledgeBase` |
| `index.ts` | Public entry: import from here only |

## Table: `document_chunks`

`id` (`docId#NNN`) · `doc_id` · `doc_title` · `page` (start page; null for FAQ) · `section` (`"4.2"`; null for FAQ) · `section_title` · `chunk_index` · `content` (prefix line + body, exactly what was embedded) · `content_hash` (`sha256:…`) · `embedding vector(768)` · `created_at`. Unique `(doc_id, chunk_index)`.

After `kb:ingest`: refund-policy 10 · return-policy 11 · shipping-policy 9 · warranty-policy 7 · nestbook-manual 21 · faq 18 = **76 chunks**.

## Endpoint

```http
POST /api/knowledge/search
{ "query": "Is liquid damage covered under warranty?", "topK": 3 }

200 { "ok": true, "results": [
  { "id": "warranty-policy#005", "docId": "warranty-policy", "docTitle": "Warranty Policy", "page": 3, "section": "4.2",
    "sectionTitle": "Exclusions: What the Warranty Does Not Cover", "content": "Warranty Policy › §4.2 Exclusions: …", "score": 0.749 },
  { "id": "faq#014", … "score": 0.687 },
  { "id": "warranty-policy#002", … "score": 0.664 } ] }

{ "query": "Do we sell refrigerators?" }      → 200 { "ok": true, "results": [] }
{ "query": "" }                               → 400 { "error": [ …zod issues… ] }
embedding API or DB down                      → 200 { "ok": false, "code": "SEARCH_FAILED", "message": "…" }
```

### `POST /api/knowledge/ask` (Part 4)

```http
POST /api/knowledge/ask
{ "question": "Is liquid damage covered under warranty?" }
```

```json
200 { "ok": true, "found": true,
      "answer": "No. Liquid damage is explicitly excluded from warranty coverage, including water and spilled drinks regardless of the amount [S1].",
      "citations": [ { "sourceId": "S1", "chunkId": "warranty-policy#005", "docTitle": "Warranty Policy", "page": 3, "section": "4.2",
                       "sectionTitle": "Exclusions: What the Warranty Does Not Cover",
                       "label": "Warranty Policy, p.3, §4.2 (Exclusions: What the Warranty Does Not Cover)" } ],
      "sources": [ { "sourceId": "S1", "chunkId": "warranty-policy#005", "docId": "warranty-policy", …, "score": 0.749, "cited": true },
                   { "sourceId": "S2", "chunkId": "faq#014", …, "cited": false }, … ],
      "stats": { "refusedBy": null, "llmCalls": 1, "inputTokens": …, "outputTokens": …, "droppedCitations": [], "searchMs": …, "generateMs": …, "totalMs": … } }

{ "question": "Do we sell refrigerators?" }  → 200 { "ok": true, "found": false, "answer": null, "citations": [], "sources": [], "stats": { "refusedBy": "threshold", "llmCalls": 0, … } }
{ "question": "" }                           → 400 { "error": [ …zod issues… ] }
embedding API or DB down                     → 200 { "ok": false, "code": "SEARCH_FAILED", "message": "…" }
Gemini down / output invalid after retry     → 200 { "ok": false, "code": "ANSWER_FAILED", "message": "…" }
```

Guarantees, each enforced in code and tested: `found:false` ⇒ `answer: null` and no citations · `found:true` ⇒ at least one citation · every citation is one of `sources[]` (invented ids are dropped from the list **and** the text) · `sources[]` best first · no chunk above the threshold ⇒ the model is never called.

## How to test

```bash
npm run kb:inspect                 # no API, no DB: chunks per document, sizes, warnings
npm run kb:inspect -- faq          # every chunk of one document (or --stage raw | clean for PDFs)
npm run kb:ingest -- --prune       # ingest; remove Part 2's sample-* leftovers
npm run kb:ingest                  # again: every document "unchanged", 0 embedded
npm run try:policies -- "How long does delivery to Jaipur take?" --all
npm run test:search                # offline, 27 tests
npm run test:search:db             # real DB, Gemini mocked, 6 tests (touches only docIds "test-search-*")
npm run eval:retrieval             # real Gemini + DB, 20 cases, bar ≥ 18/20 and all out-of-scope empty
```

Part 4 (RAG):

```bash
npm run try:ask -- "Is a laptop with a dead battery covered after 8 months?"            # answer + citations + sources + stats
npm run try:ask -- "Do we sell refrigerators?"                                         # refused by the threshold, 0 LLM calls
npm run try:ask -- "Can a customer return a laptop after 15 days?" --prompt            # also print the exact prompt
npm run test:rag                   # offline, 26 tests (Gemini mocked)
npm run test:rag:db                # real DB + real Express route, Gemini mocked, 6 tests (docIds "test-rag-*")
npm run eval:answers               # real Gemini + DB, 20 KA cases, bar ≥ 17/20 and out-of-scope + injection all pass
npm run eval:answers -- --only KA19,KA20   # rerun a few cases while debugging (no score)
```

Part 2's tools still work: `test:pgvector`, `test:pgvector:db`, `try:search`. Note: `eval:pgvector` was written for a table holding only the 8 sample chunks; once the real documents are ingested its top-1 checks compete with 76 real chunks, so `eval:retrieval` replaces it from Part 3 on.

## Latest scores

| Suite | Score | Date / setup |
|---|---|---|
| `test:search` | 27/27 | 2026-11-27 |
| `test:search:db` | 6/6 | 2026-11-27, Postgres 16 + pgvector 0.8.7 (local Docker, Supabase-style `extensions` schema) |
| `eval:retrieval` | **19/20 ✅** (bar ≥ 18, out-of-scope 3/3 empty) · hit@5 1.00 · recall@5 1.00 · MRR 0.69 | 2026-11-27, `gemini-embedding-001`, 768 dims, minScore 0.65 |
| `test:pgvector` / `test:pgvector:db` / `test:embed` (rerun, rule 29) | 10/10 · 5/5 · 20/20 | 2026-11-27 |
| `test:rag` | 26/26 | 2026-12-04 |
| `test:rag:db` | 6/6 | 2026-12-04, same local Postgres 16 + pgvector setup |
| `eval:answers` | **19/20 ✅** (bar ≥ 17; out-of-scope 3/3 + injection 1/1) · 17 generate calls · ~16k tokens · ~3.4 s per question | 2026-12-04, `gemini-2.5-flash`, prompt as in `rag.prompt.ts` |
| Reruns after Part 4 (rule 29) | `test:embed` 20/20 · `test:pgvector` 10/10 · `:db` 5/5 · `test:search` 27/27 · `:db` 6/6 · `eval:retrieval` 19/20 ✅ · `test:agent` 26/26 · `test:triage` 23/23 · `eval:extract` 19/20 and 18/20 (pre-move code: 18/20; different cases flip each run) | 2026-12-04 |

`eval:answers` detail: the two full runs scored 19/20 (KA19's first check was wrong: it forbade "O020 is late", which the correct answer "we do not know if order O020 is late" contains; fixed to forbid a "yes" verdict) and 19/20 (KA13 hit a Gemini API error, returned `ANSWER_FAILED` correctly; it passed on rerun and in the first run). KA19 also shows the citation check working: the model cited an invented `S8` twice; code dropped it both times.

KR12 ("Laptop won't charge, is it still under guarantee?") is the one miss: Warranty §3.1 ranks 3rd at 0.646, just under 0.65. The FAQ chunk that cites §3.1 is returned first (0.718), so Part 4 still gets the answer. Lowering the threshold would let near-domain noise through (probes score up to 0.638).

## Libraries

No new library in Part 4. `core/structured-output.ts` (Step 1's `generateStructured`) **moved** there from `ticket-extractor/`, because a second module now needs it (rule 5); the code is unchanged.


- **unpdf** (new, Part 3): PDF text extraction per page. Same library Part 0's `check-pdfs.mjs` uses on these exact PDFs; local, free, deterministic. Gemini-reads-the-PDF was rejected: it can reword or drop text, and these PDFs extract cleanly.
- `@prisma/client` (raw SQL via `$executeRaw` / `$queryRaw`), `zod`, `node:crypto`. pgvector is a Postgres extension, not an npm package.
