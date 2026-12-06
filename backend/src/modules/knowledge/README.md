# knowledge (Mini 2)

**What it does:** stores chunks of the policy documents as vectors in Postgres (pgvector) and finds the chunks closest in meaning to a question.
**Concept:** vector storage + similarity search (Step 5, pgvector). Ingest from PDFs is Part 3; RAG answers are Part 4.

```
storeChunks(chunks)        validate → sha256 → skip unchanged → embed(RETRIEVAL_DOCUMENT) → upsert
searchKnowledge(question)  embed(RETRIEVAL_QUERY) → ORDER BY embedding <=> q LIMIT topK, score ≥ minScore
```

## Files

| File | Job |
|---|---|
| `knowledge.schema.ts` | Zod: `ChunkInput`, `SearchOptions` (topK 5, minScore placeholder 0.65), `ChunkHit` |
| `chunk-store.ts` | **The only file with vector SQL.** Upsert, search, plus Prisma-client helpers for hashes/deletes |
| `knowledge.service.ts` | `storeChunks`, `searchKnowledge`, `deleteDocument`, `chunkId`, `contentHash` |
| `index.ts` | Public entry: import from here only |

## Table: `document_chunks`

`id` (`docId#NNN`) · `doc_id` · `doc_title` · `page` (null for FAQ) · `section` · `section_title` · `chunk_index` · `content` · `content_hash` (`sha256:…`) · `embedding vector(768)` · `created_at`. Unique `(doc_id, chunk_index)`.
Created by migration `…_knowledge_document_chunks`, which also runs `CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions`.


## How to test

```bash
npm run test:pgvector       # offline, 10 tests
npm run test:pgvector:db    # real DB, Gemini mocked, 5 tests (touches only docIds "test-pgvector-*")
npm run kb:sample           # store 8 hand-written chunks (docIds "sample-*")
npm run try:search -- "When is a zone B delivery late?"
npm run eval:pgvector       # real Gemini + DB: pass bar = all core checks
npm run explain:search      # EXPLAIN with and without an HNSW index (rolled back)
```

## Latest scores

| Suite | Score | Date / setup |
|---|---|---|
| `test:pgvector` | 10/10 | 2026-11-26 |
| `test:pgvector:db` | 5/5 | 2026-11-26, Postgres 16 + pgvector 0.8.x (local Docker, Supabase-style `extensions` schema) |
| `eval:pgvector` | **core 12/12** (info: P09 ✗) | 2026-11-26, `gemini-embedding-001`, 768 dims |

P09 (info): for "My order to Jaipur shipped 9 days ago. Is that late?", the zone table (mentions "Jaipur", 0.759) beats the delay rule (0.714). Both are in the top 5, so RAG still sees both. Lesson: a literal word match can outrank the rule you wanted; check rows by eye.

## No new libraries

Uses `@prisma/client` (raw SQL via `$executeRaw` / `$queryRaw`), `zod`, `node:crypto`. pgvector is a Postgres extension, not an npm package.
