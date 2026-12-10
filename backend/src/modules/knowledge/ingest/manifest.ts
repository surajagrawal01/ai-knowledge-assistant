// The list of documents ingest reads, and HOW each one is chunked.
//
// An explicit list, not "every file in knowledge-base/": fixtures/injection-test.md lives in
// that folder on purpose and must NEVER be ingested.
// Adding a document = adding a line here, then `npm run kb:ingest`.
import { fileURLToPath } from "node:url";

// knowledge-base/ sits at the repo root
export const DEFAULT_KB_DIR = fileURLToPath(new URL("../../../../../knowledge-base/", import.meta.url));

export type ChunkStrategy =
    | {
        kind: "clauses";
        // Hard cap: a section (or sub-topic) longer than this is split by paragraphs, with a
        // little overlap. A safety net: no clause in our documents reaches it.
        maxChars: number;
        // Manual only: split every § section at its sub-headings ("§8 Troubleshooting" →
        // one chunk per problem). The author's structure, so one topic per chunk.
        splitAtSubheadings?: boolean;
        // Shipping only: one chunk per delivery zone inside a section 
        splitZones?: boolean;
    }
    | { kind: "faq" };   // one chunk per "### Question" + its answer

export type KnowledgeDocument = {
    docId: string;      // stable machine name: filters, deletes, re-ingest, chunk ids
    docTitle: string;   // human name for citations ("Warranty Policy, p.3, §4.2")
    file: string;       // relative to the knowledge-base folder
    format: "pdf" | "markdown";
    strategy: ChunkStrategy;
};

// Policies: one chunk per numbered clause.
export const KNOWLEDGE_DOCUMENTS: readonly KnowledgeDocument[] = [
    { docId: "refund-policy", docTitle: "Refund Policy", file: "refund-policy.pdf", format: "pdf", strategy: { kind: "clauses", maxChars: 1500 } },
    { docId: "return-policy", docTitle: "Return Policy", file: "return-policy.pdf", format: "pdf", strategy: { kind: "clauses", maxChars: 1500 } },
    {
        docId: "shipping-policy", docTitle: "Shipping Policy", file: "shipping-policy.pdf", format: "pdf",
        strategy: { kind: "clauses", maxChars: 1500, splitZones: true },
    },
    { docId: "warranty-policy", docTitle: "Warranty Policy", file: "warranty-policy.pdf", format: "pdf", strategy: { kind: "clauses", maxChars: 1500 } },
    {
        docId: "nestbook-manual", docTitle: "NestBook Manual", file: "nestbook-manual.pdf", format: "pdf",
        strategy: { kind: "clauses", maxChars: 1500, splitAtSubheadings: true },
    },
    { docId: "faq", docTitle: "FAQ", file: "faq.md", format: "markdown", strategy: { kind: "faq" } },
];
