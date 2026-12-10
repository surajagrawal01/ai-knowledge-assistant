// Step ② of ingest: raw page text → clean, structured BLOCKS.
//
// Pure functions only: no file, no network, no database. Every rule here is unit-tested in
// evals/knowledge/semantic-search.offline.test.ts with tiny hand-written inputs.
//
//   fixCharacters        broken glyphs, ligatures, odd spaces
//   splitLines           pages → lines, each line remembers its page number
//   removeRepeatedLines  running headers / footers ("seen at the edge of most pages") + "Page N of M"
//   dropTitleBlock       the title + version lines before the first § heading
//   rebuildZoneTable     the flattened shipping table → one self-contained sentence per row
//   joinLines            hard-wrapped lines → headings, sub-headings, list items, paragraphs
//
// The page number travels with every line and every block (05-metadata-and-citations.md §4):
// it leaves the TEXT ("Page 2 of 4" is removed) but stays in the METADATA.
import type { PageText } from "./extract.js";

export type Line = {
    page: number;
    text: string;
    standalone: boolean;   // true = already a complete sentence (rebuilt table row): never join it
};

export type BlockKind = "heading" | "subheading" | "item" | "paragraph";

export type Block = {
    kind: BlockKind;
    page: number;            // page the block STARTS on
    text: string;            // for a heading: the full line, e.g. "§4.2 Exclusions: What the Warranty Does Not Cover"
    section: string | null;  // headings only: "4.2"
    title: string | null;    // headings and sub-headings: "Exclusions: What the Warranty Does Not Cover"
};

export type CleanResult = {
    blocks: Block[];
    removedLines: string[];   // distinct noise lines removed (header/footer/page numbers), for the ingest log
    titleBlock: string[];     // the lines dropped before the first § heading
};

// ── ① characters ─────────────────────────────────────────────────────────────────────────

const CHARACTER_FIXES: ReadonlyArray<[RegExp, string]> = [
    // The PDFs are set in Georgia, which has no "→" glyph, so the manual's menu paths
    // ("Settings → Devices → Trackpad") extract as a NUL character. Seen in the real output.
    [/\u0000/g, "→"],
    [/ﬁ/g, "fi"], [/ﬂ/g, "fl"], [/ﬀ/g, "ff"], [/ﬃ/g, "ffi"], [/ﬄ/g, "ffl"],
    [/â‚¹/g, "₹"],                                   // UTF-8 "₹" read as Windows-1252 (mojibake)
    [/[   ]/g, " "],                  // non-breaking spaces → normal space
    [/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f​]/g, ""],   // other control / zero-width chars
];

export function fixCharacters(text: string): string {
    let out = text;
    for (const [pattern, replacement] of CHARACTER_FIXES) out = out.replace(pattern, replacement);
    return out;
}

// ── ② lines ──────────────────────────────────────────────────────────────────────────────

export function splitLines(pages: PageText[]): Line[] {
    const lines: Line[] = [];
    for (const { page, text } of pages) {
        for (const raw of fixCharacters(text).split(/\r?\n/)) {
            const t = raw.replace(/[ \t]+/g, " ").trim();
            if (t !== "") lines.push({ page, text: t, standalone: false });
        }
    }
    return lines;
}

// ── ③ headers and footers ────────────────────────────────────────────────────────────────

// A line that is ONLY a page number: "7", "Page 7", "Page 7 of 10".
const PAGE_NUMBER_LINE = /^(page\s+)?\d+(\s+of\s+\d+)?$/i;

// Running headers/footers sit at the top or bottom of a page. Only those lines are candidates,
// so a body sentence that happens to repeat can never be removed.
const EDGE_LINES = 2;

// "Confidential · v2.1 · Page 2 of 3" and "… Page 3 of 3" differ only in digits.
// Comparing with digits replaced lets one rule catch footers that carry a page number.
const signature = (text: string) => text.replace(/\d+/g, "#");

export function removeRepeatedLines(lines: Line[]): { lines: Line[]; removed: string[] } {
    const byPage = new Map<number, Line[]>();
    for (const l of lines) byPage.set(l.page, [...(byPage.get(l.page) ?? []), l]);
    const pageCount = byPage.size;

    const isEdge = new Set<Line>();
    const pagesWithSignature = new Map<string, Set<number>>();
    for (const [page, pageLines] of byPage) {
        const edges = [...pageLines.slice(0, EDGE_LINES), ...pageLines.slice(-EDGE_LINES)];
        for (const l of edges) {
            isEdge.add(l);
            const sig = signature(l.text);
            pagesWithSignature.set(sig, (pagesWithSignature.get(sig) ?? new Set()).add(page));
        }
    }

    // "On most pages" = at least half of them, and never fewer than 2 (a 1-page document has no
    // way to tell a header from content, so only the page-number pattern applies there).
    const threshold = Math.max(2, Math.ceil(pageCount / 2));
    const noise = new Set([...pagesWithSignature].filter(([, pages]) => pages.size >= threshold).map(([sig]) => sig));

    const removed = new Map<string, string>();   // signature → first line seen (for the log)
    const kept = lines.filter((l) => {
        const sig = signature(l.text);
        // A § heading is never noise, even at the top of every page: comparing with digits
        // replaced would otherwise make "§2 Scope" and "§3 Scope" look like the same line.
        const drop = PAGE_NUMBER_LINE.test(l.text) || (isEdge.has(l) && noise.has(sig) && !HEADING.test(l.text));
        if (drop && !removed.has(sig)) removed.set(sig, l.text);
        return !drop;
    });
    return { lines: kept, removed: [...removed.values()] };
}

// ── ④ title block ────────────────────────────────────────────────────────────────────────

// "§4.2 Exclusions: What …". The title must start with a capital: cross-references at the start
// of a wrapped line ("§8 explains what to do if you forget it.") are body text, not headings.
const HEADING = /^§(\d+(?:\.\d+)*) ([A-Z].*)$/;

export function parseHeading(text: string): { section: string; title: string } | null {
    const m = HEADING.exec(text);
    if (!m || text.endsWith(".")) return null;
    return { section: m[1]!, title: m[2]!.trim() };
}

// The lines before the first § heading are the document title and "Version 2.1 · Effective …".
// The title is already in the metadata (docTitle), so they would only add noise to chunk 0.
export function dropTitleBlock(lines: Line[]): { lines: Line[]; titleBlock: string[] } {
    const first = lines.findIndex((l) => parseHeading(l.text) !== null);
    if (first <= 0) return { lines, titleBlock: [] };   // no § headings (or none before): keep everything
    return { lines: lines.slice(first), titleBlock: lines.slice(0, first).map((l) => l.text) };
}

// ── ⑤ the shipping table ─────────────────────────────────────────────────────────────────

// One flattened row: "B Tier-2 cities (Jaipur, Lucknow, Kochi…) 4–5 ₹79"
const ZONE_ROW = /^([A-Z]) (.+?) (\d+\s*[–-]\s*\d+) (₹[\d,]+)$/;

// "Metro cities (Mumbai, Delhi, Bengaluru…)" → "Metro cities: Mumbai, Delhi, Bengaluru…"
const formatRegions = (regions: string) => regions.replace(/^(.+?) \((.+)\)$/, "$1: $2");

// A row only means something next to its header. "B Tier-2 cities 4–5 ₹79" doesn't say what 4–5
// or ₹79 are, so each row becomes a sentence that repeats the column meanings (03-cleaning-text.md §5):
//   "Zone B (Tier-2 cities: Jaipur, Lucknow, Kochi…): delivery in 4–5 days, ₹79 shipping charge for orders up to ₹999."
export function rebuildZoneTable(lines: Line[]): Line[] {
    const out: Line[] = [];
    let i = 0;
    while (i < lines.length) {
        let end = i;
        while (end < lines.length && ZONE_ROW.test(lines[end]!.text)) end++;
        if (end - i < 2) {           // a single matching line is not a table
            out.push(lines[i]!);
            i++;
            continue;
        }
        // The header is the few lines just before the rows, starting with "Zone …"
        // (it wraps: "Zone Regions Delivery days Charge (orders up to" + "₹999)").
        let headerStart = -1;
        for (let k = out.length - 1; k >= Math.max(0, out.length - 3); k--) {
            if (/^Zone\b/.test(out[k]!.text)) { headerStart = k; break; }
        }
        let condition: string | null = null;
        if (headerStart !== -1) {
            const header = out.splice(headerStart).map((l) => l.text).join(" ");
            condition = /\(([^)]+)\)/.exec(header)?.[1] ?? null;   // "orders up to ₹999"
        }
        for (let r = i; r < end; r++) {
            const [, zone, regions, days, charge] = ZONE_ROW.exec(lines[r]!.text)!;
            const text = `Zone ${zone} (${formatRegions(regions!)}): delivery in ${days} days, ` +
                `${charge} shipping charge${condition ? ` for ${condition}` : ""}.`;
            out.push({ page: lines[r]!.page, text, standalone: true });
        }
        i = end;
    }
    return out;
}

// ── ⑥ joining lines ──────────────────────────────────────────────────────────────────────

const ITEM = /^(•|\d+\.)\s+/;
// A line that ends a sentence (optionally followed by a closing quote or bracket).
const ENDS_SENTENCE = /[.!?:]["”')]?$/;
const STARTS_NEW_SENTENCE = /^[A-Z0-9"“(]/;

// Wrapped lines fill the page width (~95–105 characters here). A line much shorter than that,
// without final punctuation, can't be the middle of a wrapped paragraph.
const MAX_SUBHEADING_CHARS = 50;
const WRAPPED_LINE_MIN_CHARS = 60;

// The manual's sub-topics ("Resetting a forgotten password") have no § number. A sub-heading is a
// short line, starting with a capital, without final punctuation, that follows a finished line.
export function isSubheading(text: string, previous: string | null): boolean {
    if (text.length > MAX_SUBHEADING_CHARS || !/^[A-Z]/.test(text)) return false;
    if (/[.!?:;,]$/.test(text) || ITEM.test(text) || HEADING.test(text)) return false;
    if (previous === null) return true;
    return ENDS_SENTENCE.test(previous) || previous.length < WRAPPED_LINE_MIN_CHARS || parseHeading(previous) !== null;
}

function appendLine(blockText: string, next: string): string {
    if (blockText.endsWith("-")) {
        // "manu-" + "facturing" → "manufacturing". A capital after the hyphen ("Wi-" + "Fi")
        // keeps the hyphen. "2–3" uses an en dash and "USB-C" never ends a line here, so both stay.
        return /^[a-z]/.test(next) ? blockText.slice(0, -1) + next : blockText + next;
    }
    return `${blockText} ${next}`;
}

const block = (kind: BlockKind, line: Line, heading: { section: string; title: string } | null = null): Block => ({
    kind,
    page: line.page,
    text: line.text,
    section: heading?.section ?? null,
    title: heading?.title ?? (kind === "subheading" ? line.text : null),
});

export function joinLines(lines: Line[]): Block[] {
    const blocks: Block[] = [];
    let open: Block | null = null;      // the paragraph/item that the next line may continue
    let previous: string | null = null; // previous RAW line (to decide "wrapped or finished?")

    for (const line of lines) {
        const heading = parseHeading(line.text);
        if (line.standalone) {
            blocks.push(block("paragraph", line));
            open = null;                       // a rebuilt table row is complete: never extend it
        } else if (heading) {
            blocks.push(block("heading", line, heading));
            open = null;
        } else if (ITEM.test(line.text)) {
            open = block("item", line);        // a list item may wrap onto the next lines
            blocks.push(open);
        } else if (isSubheading(line.text, previous)) {
            blocks.push(block("subheading", line));
            open = null;
        } else {
            // A new paragraph starts when the previous line FINISHED: it ended a sentence, or it was
            // shorter than a full-width wrapped line (a list item without a final full stop, like
            // "• A quick-start card with the setup steps from §3", followed by a new sentence).
            // A trailing hyphen always means "the word continues on the next line".
            const previousFinished = previous !== null && !previous.endsWith("-") &&
                (ENDS_SENTENCE.test(previous) || previous.length < WRAPPED_LINE_MIN_CHARS);
            const newParagraph = previousFinished && STARTS_NEW_SENTENCE.test(line.text);
            if (open !== null && !newParagraph) {
                open.text = appendLine(open.text, line.text);
            } else {
                open = block("paragraph", line);
                blocks.push(open);
            }
        }
        previous = line.text;
    }
    return blocks;
}

// ── the whole cleaning step ──────────────────────────────────────────────────────────────

export function cleanPdfPages(pages: PageText[]): CleanResult {
    const lines = splitLines(pages);
    const { lines: withoutNoise, removed } = removeRepeatedLines(lines);
    const { lines: body, titleBlock } = dropTitleBlock(withoutNoise);
    const blocks = joinLines(rebuildZoneTable(body));
    return { blocks, removedLines: removed, titleBlock };
}
