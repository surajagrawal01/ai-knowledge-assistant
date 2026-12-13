# knowledge (Mini 2)

**What it does:** turns the six ElectroNest documents into labelled chunks with vectors (ingest), and for any question returns the few chunks that answer it, with their citation fields, or nothing at all (search).
**Concepts:** vector storage + similarity search (Part 2, pgvector) · PDF extraction, cleaning, chunking, metadata, threshold tuning, retrieval evals (Part 3, semantic search). RAG answers are Part 4.

```
INGEST (npm run kb:ingest, offline)
knowledge-base/*.pdf, faq.md → extract → clean → chunk → label → validate → [unchanged? stop] → embed(RETRIEVAL_DOCUMENT) → replace rows (1 transaction)

QUERY (every request)
searchPolicies({ query }) → validate → embed(RETRIEVAL_QUERY) → ORDER BY embedding <=> q LIMIT 5, score ≥ 0.65 → { ok: true, results }
```

## Files

| File | Job |
|---|---|
| `knowledge.schema.ts` | Zod: `ChunkInput`, `SearchOptions`, `ChunkHit` (Part 2); `SearchPoliciesInput`, `PolicyResult`, `SearchPoliciesOutput` (Part 3). `DEFAULT_MIN_SCORE = 0.65`, calibrated |
| `chunk-store.ts` | **The only file with vector SQL.** Upsert, search (Part 2); `replaceDocChunks` (delete + insert in one transaction), `listStoredDocuments` (Part 3) |
| `knowledge.service.ts` | `storeChunks`, `searchKnowledge` (Part 2); `searchPolicies`, `formatCitation` (Part 3) |
| `knowledge.routes.ts` | `POST /api/knowledge/search` (thin: Zod → `searchPolicies`) |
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

Part 4 adds `POST /api/knowledge/ask` next to it.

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

Part 2's tools still work: `test:pgvector`, `test:pgvector:db`, `try:search`. Note: `eval:pgvector` was written for a table holding only the 8 sample chunks; once the real documents are ingested its top-1 checks compete with 76 real chunks, so `eval:retrieval` replaces it from Part 3 on.

## Latest scores

| Suite | Score | Date / setup |
|---|---|---|
| `test:search` | 27/27 | 2026-11-27 |
| `test:search:db` | 6/6 | 2026-11-27, Postgres 16 + pgvector 0.8.7 (local Docker, Supabase-style `extensions` schema) |
| `eval:retrieval` | **19/20 ✅** (bar ≥ 18, out-of-scope 3/3 empty) · hit@5 1.00 · recall@5 1.00 · MRR 0.69 | 2026-11-27, `gemini-embedding-001`, 768 dims, minScore 0.65 |
| `test:pgvector` / `test:pgvector:db` / `test:embed` (rerun, rule 29) | 10/10 · 5/5 · 20/20 | 2026-11-27 |

KR12 ("Laptop won't charge, is it still under guarantee?") is the one miss: Warranty §3.1 ranks 3rd at 0.646, just under 0.65. The FAQ chunk that cites §3.1 is returned first (0.718), so Part 4 still gets the answer. Lowering the threshold would let near-domain noise through (probes score up to 0.638).

## Libraries

- **unpdf** (new, Part 3): PDF text extraction per page. Same library Part 0's `check-pdfs.mjs` uses on these exact PDFs; local, free, deterministic. Gemini-reads-the-PDF was rejected: it can reword or drop text, and these PDFs extract cleanly.
- `@prisma/client` (raw SQL via `$executeRaw` / `$queryRaw`), `zod`, `node:crypto`. pgvector is a Postgres extension, not an npm package.
