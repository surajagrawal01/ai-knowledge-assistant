// Loads and validates the hand-written sample chunks and the eval cases.
// Shared by scripts/knowledge/*, the real eval (run.ts) and the offline tests.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { chunkId, ChunkInputSchema, type ChunkInput } from "../../../src/modules/knowledge/index.js";

const SampleFileSchema = z.object({
    chunks: z.array(ChunkInputSchema.extend({ key: z.string().min(1) })).min(1),
});

export type SampleChunk = ChunkInput & { key: string };

export function loadSampleChunks(): SampleChunk[] {
    const raw = JSON.parse(readFileSync(new URL("./sample-chunks.json", import.meta.url), "utf8"));
    const { chunks } = SampleFileSchema.parse(raw);
    const keys = new Set<string>();
    for (const c of chunks) {
        if (!c.docId.startsWith("sample-")) throw new Error(`sample chunk ${c.key}: docId must start with "sample-"`);
        if (keys.has(c.key)) throw new Error(`sample chunk key ${c.key} is duplicated`);
        keys.add(c.key);
    }
    return chunks;
}

// Strip the label before storing: `key` is not a column.
export const toChunkInput = ({ key: _key, ...chunk }: SampleChunk): ChunkInput => chunk;

export const sampleDocIds = (chunks: SampleChunk[]) => [...new Set(chunks.map((c) => c.docId))];

// stored id ("sample-shipping-policy#001") → short label ("ship-2"), for readable output
export function labelsById(chunks: SampleChunk[]): Map<string, string> {
    return new Map(chunks.map((c) => [chunkId(c.docId, c.chunkIndex), c.key]));
}

const CasesSchema = z.object({
    top: z.array(z.object({
        id: z.string(),
        level: z.enum(["core", "info"]),
        question: z.string().min(1),
        expected: z.string().min(1),
        note: z.string().optional(),
    })).min(1),
    outOfScope: z.array(z.object({ id: z.string(), question: z.string().min(1) })).min(1),
    filter: z.object({ id: z.string(), question: z.string().min(1), docIds: z.array(z.string()).min(1), note: z.string().optional() }),
});
export type PgvectorCases = z.infer<typeof CasesSchema>;

// Throws if a case points at a sample key or docId that doesn't exist: a typo must fail loudly,
// not silently "fail" a retrieval check.
export function loadCases(chunks: SampleChunk[]): PgvectorCases {
    const raw = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
    const cases = CasesSchema.parse(raw);
    const keys = new Set(chunks.map((c) => c.key));
    const docIds = new Set(sampleDocIds(chunks));
    for (const c of cases.top) {
        if (!keys.has(c.expected)) throw new Error(`case ${c.id}: unknown sample key "${c.expected}"`);
    }
    for (const d of cases.filter.docIds) {
        if (!docIds.has(d)) throw new Error(`case ${cases.filter.id}: unknown docId "${d}"`);
    }
    return cases;
}
