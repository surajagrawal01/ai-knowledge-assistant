import { Router } from "express";
import { SearchPoliciesInputSchema } from "./knowledge.schema.js";
import { searchPolicies } from "./knowledge.service.js";
import { AskRequestSchema } from "./rag.schema.js";
import { askKnowledge } from "./rag.service.js";

export const knowledgeRouter = Router();

// Rule 12: every concept gets its own endpoint, so semantic search (Part 3) and RAG (Part 4)
// can each be tested alone. Both stay, even though /ask uses search inside.
//
//   POST /api/knowledge/search   { "query": "...", "topK"?: 1–10, "minScore"?: 0–1, "docIds"?: ["warranty-policy"] }
//   400 { error: [zod issues] }                       bad request body
//   200 { ok: true, results: [...] }                  best first; [] = nothing relevant (a normal answer)
//   200 { ok: false, code: "SEARCH_FAILED", message } embedding API or DB unavailable (rule 33: not an HTTP error)
//   500 { error: "Internal server error" }            a bug (app.ts error middleware)
knowledgeRouter.post("/search", async (req, res, next) => {
    const parsed = SearchPoliciesInputSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues });
        return;
    }
    try {
        res.json(await searchPolicies(parsed.data));
    } catch (err) {
        next(err);
    }
});

// Part 4: RAG. The /knowledge page calls this.
//
//   POST /api/knowledge/ask   { "question": "..." }   (trimmed, 3–500 characters)
//   400 { error: [zod issues] }                                    bad request body
//   200 { ok: true, found: true,  answer, citations[], sources[], stats }   cited answer
//   200 { ok: true, found: false, answer: null, citations: [], sources, stats }   "I couldn't find this"
//   200 { ok: false, code: "SEARCH_FAILED" | "ANSWER_FAILED", message }     AI/DB unavailable (rule 33)
//   500 { error: "Internal server error" }                         a bug (app.ts error middleware)
knowledgeRouter.post("/ask", async (req, res, next) => {
    const parsed = AskRequestSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues });
        return;
    }
    try {
        res.json(await askKnowledge(parsed.data.question));
    } catch (err) {
        next(err);
    }
});
