// Public entry of the knowledge module (Mini 2)
export { storeChunks, searchKnowledge, deleteDocument, chunkId, contentHash } from "./knowledge.service.js";
export {
    ChunkInputSchema,
    SearchOptionsSchema,
    ChunkHitSchema,
    DOC_ID_PATTERN,
    DEFAULT_TOP_K,
    DEFAULT_MIN_SCORE,
    MAX_TOP_K,
    type ChunkInput,
    type ChunkHit,
    type SearchOptions,
    type ResolvedSearchOptions,
    type StoreResult,
} from "./knowledge.schema.js";

export {
    toVectorLiteral,
    buildSearchQuery,
    searchByVector,
    upsertChunks,
    getStoredChunks,
    countChunks,
    type StoredChunk,
    type StoredChunkInfo,
} from "./chunk-store.js";
