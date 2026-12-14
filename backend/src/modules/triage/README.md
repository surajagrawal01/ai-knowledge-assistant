# triage (Mini 1, Part C)

Paste a messy customer message and get a **verified** suggestion. A human then clicks **Yes**, and only then is a ticket created.

```
POST /api/triage { message }
  ① extractTicket(message)          Part A: messy text → TicketExtraction
  ② gate                            extraction failed → escalate_to_human, no agent
  ③ buildBrief(...)                 the extraction, labelled "VERIFY with tools"; the message quoted as untrusted data
  ④ runAgent(... finish: submitTriage)
                                    B2's loop, 7 read tools, ctx.customerId = the claimed customer (ownership ON)
  ⑤ applyTriageRules(...)           code has the final word (below)
  ⑥ saveProposal(...)               stored on the SERVER under tr_xxxxxxxx
  → { triageId, extracted, suggestion, appliedRules, confirmable, trace, stats }

POST /api/triage/:id/confirm        → createTicket() from the stored copy → { ticketId, alreadyConfirmed }
POST /api/triage/:id/reject         → { ok: true }
```

This module adds no new AI concept. It's wiring: it imports `ticket-extractor` and `support-agent` and doesn't change them. The only change to B2 is the optional `finish` input of `runAgent`.

## Files

| File | Job |
|---|---|
| `triage.schema.ts` | `TriageSuggestionSchema` (the finish tool's args), request schemas, response types |
| `submit-triage.tool.ts` | the finish tool: the run ends when the model calls it, alone, with valid args |
| `triage.prompt.ts` | `TRIAGE_SYSTEM_PROMPT` + `buildBrief()` |
| `triage.rules.ts` | pure rules, tested offline |
| `proposal-store.ts` | in-memory `Map`, 30-minute expiry |
| `create-ticket.ts` | the **only** DB write in Mini 1. Not a tool. |
| `triage.service.ts` | `triage()`, `confirmTriage()`, `rejectTriage()` |
| `triage.routes.ts` | the 3 endpoints |

## Rules in code

| If… | Then |
|---|---|
| no customer, or the customer / order isn't in the DB | `verified → false` |
| the order or the linked ticket belongs to **another** customer | `escalate_to_human` |
| `create_ticket` but not verified | `ask_customer` |
| the extraction said `needs_human` (safety, legal) | `escalate_to_human`, always |
| premium customer with a proposed ticket | priority one level up |
| `create_ticket` without `proposed_ticket` | rejected by the schema inside the loop; the model must fix it |

Every rule that fires is listed in `appliedRules`, and the UI shows it.

## Human in the loop

- The model never writes. `createTicket` is not in any tool registry, so the model has no way to call it.
- The browser can only say yes or no to an **ID**. The ticket is built from the server's own copy, so it can't be edited in DevTools.
- Confirm can be repeated safely. A double-click, or two requests at once, still makes one ticket: the second request waits for the first insert.
- The ticket ID (`T016`) is "highest + 1" inside a transaction. If two inserts pick the same ID, the primary key rejects one and it retries.
- Only `create_ticket` can be confirmed (otherwise 409). Unknown or expired IDs get 404.

### Trade-off: the in-memory proposal store

Proposals are lost when the server restarts and aren't shared between server instances. That's fine for Mini 1. Mini 3 moves the store to Redis or a DB table, behind the same `saveProposal` / `getProposal` functions.

## Run it

```bash
npm run test:triage        # offline: rules, schema, brief, store, confirm idempotency (no AI, no DB)
npm run check:confirm      # the confirm path on the real DB (creates a test ticket and deletes it again)
npm run db:seed && npm run eval:triage -- --pause 45000   # 14 cases on the real model, pass bar 12/14
```

One triage is 1 extraction call plus 3–6 agent calls. On the free tier, use `--pause` or `--only TR01,TR13`.
