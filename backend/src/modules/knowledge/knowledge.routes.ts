import { Router } from "express";
import { SearchPoliciesInputSchema } from "./knowledge.schema.js";
import { searchPolicies } from "./knowledge.service.js";

export const knowledgeRouter = Router();

// (Part 4's POST /api/knowledge/ask is added next to it later).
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
