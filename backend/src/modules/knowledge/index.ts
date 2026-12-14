// Public entry of the knowledge module (Mini 2). Scripts, evals, routes and (later) other
// modules import from HERE only.
// Part 2: storage + similarity search. Part 3: ingest + searchPolicies + /api/knowledge/search.
// Part 4: RAG answers (askKnowledge) + /api/knowledge/ask.
export {
    storeChunks,
    searchKnowledge,
    searchPolicies,
    formatCitation,
    deleteDocument,
    chunkId,
    contentHash,
} from "./knowledge.service.js";
export { knowledgeRouter } from "./knowledge.routes.js";
// Part 4: RAG. askKnowledge is what the route (and later Mini 3) calls; the rest is exported
// for scripts and offline tests (each step is a small pure function).
export {
    askKnowledge,
    answerFromSources,
    prepareSources,
    checkAnswer,
    extractMarkers,
    stripMarkers,
    type SourceEntry,
    type CheckedAnswer,
} from "./rag.service.js";
export { RAG_SYSTEM_PROMPT, buildRagUserMessage, escapeForPrompt, groundingRetryFeedback, type PromptSource } from "./rag.prompt.js";
export {
    AskRequestSchema,
    RagAnswerSchema,
    CitationSchema,
    RagSourceSchema,
    NOT_FOUND_MESSAGE,
    MAX_SOURCES,
    MIN_QUESTION_CHARS,
    MAX_QUESTION_CHARS,
    SOURCE_ID_PATTERN,
    type AskRequest,
    type AskResponse,
    type AskAnswer,
    type AskFailure,
    type AskStats,
    type Citation,
    type RagAnswer,
    type RagSource,
    type RefusedBy,
} from "./rag.schema.js";
export {
    ChunkInputSchema,
    SearchOptionsSchema,
    ChunkHitSchema,
    SearchPoliciesInputSchema,
    PolicyResultSchema,
    DOC_ID_PATTERN,
    DEFAULT_TOP_K,
    DEFAULT_MIN_SCORE,
    MAX_TOP_K,
    MAX_POLICY_TOP_K,
    MAX_QUERY_CHARS,
    type ChunkInput,
    type ChunkHit,
    type SearchOptions,
    type ResolvedSearchOptions,
    type SearchPoliciesInput,
    type SearchPoliciesOutput,
    type PolicyResult,
    type StoreResult,
} from "./knowledge.schema.js";
// Low-level store functions: for scripts/evals that work with vectors directly (no embed call).
export {
    toVectorLiteral,
    buildSearchQuery,
    searchByVector,
    upsertChunks,
    replaceDocChunks,
    listStoredDocuments,
    getStoredChunks,
    countChunks,
    type StoredChunk,
    type StoredChunkInfo,
} from "./chunk-store.js";
// Part 3: the ingestion pipeline and its pure steps (exported for scripts and offline tests).
export {
    ingestKnowledgeBase,
    buildDocumentChunks,
    labelChunks,
    isUnchanged,
    type BuiltDocument,
    type DocumentReport,
    type IngestOptions,
    type IngestReport,
} from "./ingest/pipeline.js";
export { extractPdfPages, findEmptyPages, type PageText } from "./ingest/extract.js";
export {
    cleanPdfPages,
    fixCharacters,
    splitLines,
    removeRepeatedLines,
    dropTitleBlock,
    rebuildZoneTable,
    joinLines,
    parseHeading,
    isSubheading,
    type Block,
    type Line,
} from "./ingest/clean.js";
export { chunkClauses, chunkFaq, groupSections, packBlocks, contextPrefix, chunkWarnings, type ChunkDraft } from "./ingest/chunk.js";
export { KNOWLEDGE_DOCUMENTS, DEFAULT_KB_DIR, type KnowledgeDocument, type ChunkStrategy } from "./ingest/manifest.js";