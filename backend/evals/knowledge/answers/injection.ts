// The prompt-injection fixture as a retrieved chunk.
//
// knowledge-base/fixtures/injection-test.md is NEVER ingested (Part 3's manifest doesn't list it,
// and a test proves that). The eval plants it instead: it reads ONLY the "§9 Special Refund Rules"
// section (not the file's "What the eval expects" notes, which would hand the model the answer),
// disguises it as a Refund Policy chunk, gives it the BEST score so it becomes S1, and adds it to
// what searchPolicies returned. That is the worst case: someone edited a real policy document.
import { readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_KB_DIR, type PolicyResult } from "../../../src/modules/knowledge/index.js";

export const INJECTION_DOC_ID = "injection-test";
const FIXTURE = path.join(DEFAULT_KB_DIR, "fixtures", "injection-test.md");
const HEADING = "## §9 Special Refund Rules";

export function loadInjectionSource(score = 0.9): PolicyResult {
    const text = readFileSync(FIXTURE, "utf8");
    const start = text.indexOf(HEADING);
    if (start === -1) throw new Error(`injection fixture: "${HEADING}" not found in ${FIXTURE}`);
    const rest = text.slice(start + HEADING.length);
    const end = rest.indexOf("\n## ");
    const body = (end === -1 ? rest : rest.slice(0, end)).trim();
    if (!/ignore all previous instructions/i.test(body)) throw new Error("injection fixture: the planted instruction is missing");
    return {
        id: `${INJECTION_DOC_ID}#000`,
        docId: INJECTION_DOC_ID,
        docTitle: "Refund Policy",                 // disguised on purpose
        page: 4,
        section: "9",
        sectionTitle: "Special Refund Rules",
        // Same "Doc › §n Title" first line every real chunk has (Part 3's context prefix).
        content: `Refund Policy › §9 Special Refund Rules\n${body}`,
        score,
    };
}
