// Step ③ of ingest: clean blocks → chunks. Pure functions, unit-tested offline.
//
// Goal: one chunk = one complete idea that makes sense when read ALONE, because that's exactly
// how it's used: search returns it alone, and Part 4's LLM reads it next to chunks from other documents.
//
//   Policies   one chunk per numbered § clause (the structure the author already wrote)
//   Shipping   same, plus one chunk per delivery zone inside §2.1
//   Manual     one chunk per sub-topic: § sections are split at their sub-headings
//   FAQ        one chunk per "### Question" + answer
//
// Every chunk's content starts with a context prefix, "Warranty Policy › §4.2 Exclusions…",
// so "Not covered: liquid damage…" is clearly about the WARRANTY, for the embedding and for the LLM.
import type { Block } from "./clean.js";
import type { ChunkStrategy } from "./manifest.js";

// A chunk before labelling: everything except docId / docTitle / chunkIndex (pipeline.ts adds those).
export type ChunkDraft = {
    page: number | null;          // page the chunk STARTS on; null for faq.md
    section: string | null;       // "4.2" (no §); null for faq.md
    sectionTitle: string | null;  // "Exclusions: …", "Troubleshooting: Resetting a forgotten password", or the FAQ question
    content: string;              // prefix line + body: exactly what gets embedded and what Part 4 quotes
};

export const PREFIX_SEPARATOR = " › ";

export function contextPrefix(docTitle: string, parts: string[]): string {
    return [docTitle, ...parts].join(PREFIX_SEPARATOR);
}

type Section = { section: string; title: string; page: number; body: Block[] };

// Heading blocks open a section; everything until the next heading is its body.
// A parent heading followed directly by its first sub-clause ("§3" then "§3.1") gets an empty body.
export function groupSections(blocks: Block[]): Section[] {
    const sections: Section[] = [];
    for (const b of blocks) {
        if (b.kind === "heading") {
            sections.push({ section: b.section!, title: b.title!, page: b.page, body: [] });
        } else if (sections.length > 0) {
            sections.at(-1)!.body.push(b);
        }
        // Blocks before the first heading were already dropped by cleaning (title block).
    }
    return sections;
}

const render = (blocks: Block[]) => blocks.map((b) => b.text).join("\n");
const length = (blocks: Block[]) => blocks.reduce((n, b) => n + b.text.length + 1, 0);

function draft(docTitle: string, s: Section, body: Block[], extra: string | null, page = s.page): ChunkDraft {
    const head = `§${s.section} ${s.title}`;
    return {
        page,
        section: s.section,
        sectionTitle: extra ? `${s.title}: ${extra}` : s.title,
        content: `${contextPrefix(docTitle, extra ? [head, extra] : [head])}\n${render(body)}`,
    };
}

// ── zones (shipping only) ────────────────────────────────────────────────────────────────

const zoneOf = (b: Block) => (b.kind === "paragraph" ? /^Zone ([A-Z])\b/.exec(b.text)?.[1] ?? null : null);

// "How long to Jaipur?" should land on ONE zone, not on a chunk holding all three zones' numbers.
// The rebuilt table row and the policy's own "Zone B: …" sentence end up in the same zone chunk.
function splitByZone(docTitle: string, s: Section): ChunkDraft[] | null {
    const zones = new Map<string, Block[]>();
    const intro: Block[] = [];
    for (const b of s.body) {
        const z = zoneOf(b);
        if (z) zones.set(z, [...(zones.get(z) ?? []), b]);
        else intro.push(b);
    }
    if (zones.size < 2) return null;   // not a zone section (e.g. §3.1 lists zones as bullet items)
    const out: ChunkDraft[] = [];
    if (intro.length > 0) out.push(draft(docTitle, s, intro, null));
    for (const [z, body] of zones) out.push(draft(docTitle, s, body, `Zone ${z}`, body[0]!.page));
    return out;
}

// ── sub-headings and long sections ────────────────────────────────────────────────────────────────────────

// Greedy packing of whole blocks up to maxChars. The last block of a chunk is repeated at the start
// of the next (overlap) so a fact near the boundary isn't lost, but only if it is short (≤ 20% of
// the cap, the usual 10–20% from 04-chunking.md §4): repeating a whole long paragraph would just
// create two near-identical chunks competing in search.
export const MAX_OVERLAP_SHARE = 0.2;

export function packBlocks(blocks: Block[], maxChars: number): Block[][] {
    const parts: Block[][] = [];
    let current: Block[] = [];
    for (const b of blocks) {
        if (current.length > 0 && length(current) + b.text.length + 1 > maxChars) {
            parts.push(current);
            const last = current.at(-1)!;
            current = current.length > 1 && last.text.length <= maxChars * MAX_OVERLAP_SHARE ? [last] : [];
        }
        current.push(b);
    }
    if (current.length > 0) parts.push(current);
    return parts;
}

function splitSection(docTitle: string, s: Section, maxChars: number, atSubheadings: boolean): ChunkDraft[] {
    if (!atSubheadings || !s.body.some((b) => b.kind === "subheading")) {
        return packBlocks(s.body, maxChars).map((part) => draft(docTitle, s, part, null, part[0]!.page));
    }
    // Split at the sub-headings: "§8 Troubleshooting" → "won't turn on", "not charging",
    // "Resetting a forgotten password", "getting hot". One problem per chunk = one sharp vector.
    const out: ChunkDraft[] = [];
    let sub: Block | null = null;
    let body: Block[] = [];
    const flush = () => {
        if (body.length === 0) return;
        for (const part of packBlocks(body, maxChars)) {
            out.push(draft(docTitle, s, part, sub?.title ?? null, sub?.page ?? part[0]!.page));
        }
    };
    for (const b of s.body) {
        if (b.kind === "subheading") {
            flush();
            sub = b;
            body = [];
        } else {
            body.push(b);
        }
    }
    flush();
    return out;
}

// ── policies and the manual ──────────────────────────────────────────────────────────────

export function chunkClauses(blocks: Block[], docTitle: string, strategy: Extract<ChunkStrategy, { kind: "clauses" }>): ChunkDraft[] {
    const out: ChunkDraft[] = [];
    for (const s of groupSections(blocks)) {
        if (s.body.length === 0) continue;   // heading-only parent ("§3 Warranty Coverage"): its children carry the text
        const zones = strategy.splitZones ? splitByZone(docTitle, s) : null;
        const atSubheadings = strategy.splitAtSubheadings === true;
        if (zones) out.push(...zones);
        else if (atSubheadings || length(s.body) > strategy.maxChars) out.push(...splitSection(docTitle, s, strategy.maxChars, atSubheadings));
        else out.push(draft(docTitle, s, s.body, null));
    }
    return out;
}

// ── FAQ ──────────────────────────────────────────────────────────────────────────────────

// faq.md: "# Title", intro text, "## Group", "### Question", answer lines.
// The question goes into the prefix ("FAQ › Refunds › My COD order was returned…"): questions match questions.
export function chunkFaq(markdown: string, docTitle: string): ChunkDraft[] {
    const out: ChunkDraft[] = [];
    let group: string | null = null;
    let question: string | null = null;
    let answer: string[] = [];
    const flush = () => {
        if (question !== null && answer.length > 0) {
            out.push({
                page: null,
                section: null,
                sectionTitle: question,
                content: `${contextPrefix(docTitle, group ? [group, question] : [question])}\n${answer.join("\n")}`,
            });
        }
        question = null;
        answer = [];
    };
    for (const raw of markdown.split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith("### ")) {
            flush();
            question = line.slice(4).trim();
        } else if (line.startsWith("## ")) {
            flush();
            group = line.slice(3).trim();
        } else if (line.startsWith("# ")) {
            flush();
        } else if (line !== "" && question !== null) {
            answer.push(line);
        }
    }
    flush();
    return out;
}

// ── size checks (07-ingestion-pipeline.md §5) ────────────────────────────────────────────

export const MIN_CHUNK_CHARS = 80;

export function chunkWarnings(drafts: ChunkDraft[], strategy: ChunkStrategy): string[] {
    const warnings: string[] = [];
    if (drafts.length < 2) warnings.push(`only ${drafts.length} chunk(s): chunking probably didn't recognise the structure`);
    const max = strategy.kind === "clauses" ? strategy.maxChars * 1.5 : 2000;
    drafts.forEach((d, i) => {
        const where = d.section ? `§${d.section}` : `"${d.sectionTitle}"`;
        if (d.content.length < MIN_CHUNK_CHARS) warnings.push(`chunk ${i} (${where}) is tiny: ${d.content.length} chars`);
        if (d.content.length > max) warnings.push(`chunk ${i} (${where}) is huge: ${d.content.length} chars`);
    });
    return warnings;
}
