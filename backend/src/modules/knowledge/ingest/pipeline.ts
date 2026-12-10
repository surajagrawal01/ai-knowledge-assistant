// The ingestion pipeline: one re-runnable program that fills
// document_chunks from knowledge-base/ and leaves the table in the same known state every time.
//
//   for each document:
//     ① extract   page by page                   (extract.ts)          ┐
//     ② clean     headers, footers, lines, table (clean.ts)            │ buildDocumentChunks():
//     ③ chunk     by §, sub-heading, zone, Q&A   (chunk.ts)            │ pure + file read,
//     ④ label     docId, title, chunkIndex       (here)                │ no network, no DB
//     ⑤ validate  Zod, every chunk               (ChunkInputSchema)    ┘
//     compare with what's stored → identical? "unchanged", stop here (no API call, no write)
//     ⑥ embed     RETRIEVAL_DOCUMENT, batched    (core/llm.ts embed)
//     ⑦ store     delete + insert, ONE transaction (chunk-store.ts replaceDocChunks)
//
// A failure in any step skips THAT document and keeps its old rows; the other documents continue.
import path from "node:path";
import { z } from "zod";
import { embed } from "../../../core/llm.js";
import { getStoredChunks, listStoredDocuments, replaceDocChunks, type StoredChunk, type StoredChunkInfo } from "../chunk-store.js";
import { ChunkInputSchema, type ChunkInput } from "../knowledge.schema.js";
import { chunkId, contentHash, deleteDocument } from "../knowledge.service.js";
import { chunkClauses, chunkFaq, chunkWarnings, type ChunkDraft } from "./chunk.js";
import { cleanPdfPages } from "./clean.js";
import { extractPdfPages, findEmptyPages, readMarkdown } from "./extract.js";
import { DEFAULT_KB_DIR, KNOWLEDGE_DOCUMENTS, type KnowledgeDocument } from "./manifest.js";

export type BuiltDocument = {
    doc: KnowledgeDocument;
    pages: number | null;        // null for Markdown
    chunks: ChunkInput[];
    warnings: string[];
    removedLines: string[];      // header/footer lines that cleaning removed (for the log)
};

// ④ label: the draft gets its document and its position. The service derives id + hash later.
export function labelChunks(doc: KnowledgeDocument, drafts: ChunkDraft[]): ChunkInput[] {
    return drafts.map((d, chunkIndex) => ({ docId: doc.docId, docTitle: doc.docTitle, chunkIndex, ...d }));
}

// Steps ①–⑤ for one document. Reads one file; no network, no database. Scripts and offline
// tests call this directly to look at the exact chunks ingest would store.
export async function buildDocumentChunks(doc: KnowledgeDocument, kbDir: string = DEFAULT_KB_DIR): Promise<BuiltDocument> {
    const filePath = path.join(kbDir, doc.file);
    const warnings: string[] = [];
    let drafts: ChunkDraft[];
    let pages: number | null = null;
    let removedLines: string[] = [];

    if (doc.format === "pdf") {
        if (doc.strategy.kind !== "clauses") throw new Error(`${doc.docId}: PDFs are chunked by clauses`);
        const raw = await extractPdfPages(filePath);
        pages = raw.length;
        for (const p of findEmptyPages(raw)) warnings.push(`page ${p}: no text extracted (scanned page?)`);
        const cleaned = cleanPdfPages(raw);
        removedLines = cleaned.removedLines;
        drafts = chunkClauses(cleaned.blocks, doc.docTitle, doc.strategy);
    } else {
        if (doc.strategy.kind !== "faq") throw new Error(`${doc.docId}: Markdown is chunked per question`);
        drafts = chunkFaq(await readMarkdown(filePath), doc.docTitle);
    }

    warnings.push(...chunkWarnings(drafts, doc.strategy));
    // ⑤ validate at the boundary: an empty content or a bad docId fails HERE, loudly,
    // not later as a citation that points nowhere.
    const chunks = z.array(ChunkInputSchema).parse(labelChunks(doc, drafts));
    return { doc, pages, chunks, warnings, removedLines };
}

// The new chunks are identical to the stored ones when every position has the same id,
// content hash and metadata. Then there is nothing to embed or write.
export function isUnchanged(stored: StoredChunkInfo[], next: ChunkInput[]): boolean {
    if (stored.length !== next.length) return false;
    const byIndex = new Map(stored.map((s) => [s.chunkIndex, s]));
    return next.every((c) => {
        const s = byIndex.get(c.chunkIndex);
        return (
            s !== undefined &&
            s.id === chunkId(c.docId, c.chunkIndex) &&
            s.contentHash === contentHash(c.content) &&
            s.docTitle === c.docTitle &&
            s.page === c.page &&
            s.section === c.section &&
            s.sectionTitle === c.sectionTitle
        );
    });
}

export type DocumentReport = {
    docId: string;
    status: "ingested" | "unchanged" | "failed" | "dry-run";
    chunks: number;
    embedded: number;     // texts sent to embed() for this document (0 when unchanged)
    warnings: string[];
    error: string | null;
};

export type IngestReport = {
    documents: DocumentReport[];
    leftovers: string[];  // docIds in the table that the manifest doesn't know about
    pruned: string[];     // leftovers deleted because prune was on
    embeddedTexts: number;   // texts sent to embed() in total (one request per changed document)
    ms: number;
};

export type IngestOptions = {
    documents?: readonly KnowledgeDocument[];   // default: the manifest (tests pass their own)
    kbDir?: string;
    only?: string[];       // ingest just these docIds
    force?: boolean;       // re-embed even when unchanged (e.g. after changing EMBEDDING_MODEL)
    dryRun?: boolean;      // steps ①–⑤ only: no API, no DB
    prune?: boolean;       // delete leftovers (docIds not in the manifest)
};

async function ingestOne(doc: KnowledgeDocument, kbDir: string, options: IngestOptions): Promise<DocumentReport> {
    const report: DocumentReport = { docId: doc.docId, status: "failed", chunks: 0, embedded: 0, warnings: [], error: null };
    let built: BuiltDocument;
    try {
        built = await buildDocumentChunks(doc, kbDir);
    } catch (err) {
        report.error = `build failed: ${err instanceof Error ? err.message : String(err)}`;
        return report;   // old rows untouched
    }
    report.chunks = built.chunks.length;
    report.warnings = built.warnings;
    if (options.dryRun) return { ...report, status: "dry-run" };

    if (!options.force && isUnchanged(await getStoredChunks([doc.docId]), built.chunks)) {
        return { ...report, status: "unchanged" };
    }

    // ⑥ embed the WHOLE document (07 §3: "re-do the whole document if anything changed").
    // Simpler than per-chunk diffs, and a document is < 50 chunks = one embed request.
    // Not caught here: an embed failure throws, and ingestKnowledgeBase records it for this doc only.
    const vectors = await embed(built.chunks.map((c) => c.content), { taskType: "RETRIEVAL_DOCUMENT" });
    const rows: StoredChunk[] = built.chunks.map((c, i) => ({
        ...c,
        id: chunkId(c.docId, c.chunkIndex),
        contentHash: contentHash(c.content),
        embedding: vectors[i]!,
    }));
    // ⑦ store: delete + insert in one transaction
    await replaceDocChunks(doc.docId, rows);
    return { ...report, status: "ingested", embedded: rows.length };
}

export async function ingestKnowledgeBase(options: IngestOptions = {}): Promise<IngestReport> {
    const started = Date.now();
    const kbDir = options.kbDir ?? DEFAULT_KB_DIR;
    const all = options.documents ?? KNOWLEDGE_DOCUMENTS;
    const unknown = (options.only ?? []).filter((id) => !all.some((d) => d.docId === id));
    if (unknown.length > 0) throw new Error(`ingest: unknown docId(s): ${unknown.join(", ")}`);
    const docs = options.only ? all.filter((d) => options.only!.includes(d.docId)) : all;

    const documents: DocumentReport[] = [];
    // Sequential on purpose: one embed request at a time stays far from the rate limit,
    // and the log reads in manifest order.
    for (const doc of docs) {
        try {
            documents.push(await ingestOne(doc, kbDir, options));
        } catch (err) {
            // Embedding or the DB failed for this document: its old rows are still there (the
            // transaction never ran or rolled back). Record it and carry on with the next one.
            documents.push({
                docId: doc.docId, status: "failed", chunks: 0, embedded: 0, warnings: [],
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    let leftovers: string[] = [];
    const pruned: string[] = [];
    if (!options.dryRun) {
        const known = new Set(all.map((d) => d.docId));
        leftovers = (await listStoredDocuments()).map((d) => d.docId).filter((id) => !known.has(id));
        if (options.prune) {
            for (const id of leftovers) {
                await deleteDocument(id);
                pruned.push(id);
            }
        }
    }

    return {
        documents,
        leftovers,
        pruned,
        embeddedTexts: documents.reduce((n, d) => n + d.embedded, 0),
        ms: Date.now() - started,
    };
}
