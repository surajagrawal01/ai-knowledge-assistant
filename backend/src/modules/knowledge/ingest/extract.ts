// Step ① of ingest: get text out of a file, PAGE BY PAGE
//
// Page numbers are what make "Warranty Policy, p.3, §4.2" possible. Once pages are merged
// into one string they can't be recovered, so this file never merges them.
//
// Library: unpdf. Fast, free, local and deterministic: the same PDF gives 
// the same text every run, which keeps ingest re-runnable and the retrieval evals stable.
import { readFile } from "node:fs/promises";
import { extractText, getDocumentProxy } from "unpdf";

export type PageText = {
    page: number;   // 1-based, as printed in the PDF footer
    text: string;   // raw text of that page: still has headers, footers, hard line breaks
};

export async function extractPdfPages(filePath: string): Promise<PageText[]> {
    const pdf = await getDocumentProxy(new Uint8Array(await readFile(filePath)));
    const { text } = await extractText(pdf, { mergePages: false });
    return text.map((t, i) => ({ page: i + 1, text: t }));
}

// A page with (almost) no text is a scanned page or an extraction failure. We don't do OCR
// (ElectroNest's PDFs are digital), but we must NOT silently index nothing: the caller logs it.
export const MIN_PAGE_CHARS = 20;

export function findEmptyPages(pages: PageText[]): number[] {
    return pages.filter((p) => p.text.replace(/\s+/g, "").length < MIN_PAGE_CHARS).map((p) => p.page);
}

export async function readMarkdown(filePath: string): Promise<string> {
    return readFile(filePath, "utf8");
}
