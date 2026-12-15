# AI Operations Assistant

**An AI support workspace that turns messy customer messages into verified, human-approved tickets, and answers policy questions from company documents with page-and-section citations.**

Built with TypeScript, Next.js, Express, PostgreSQL + pgvector and Google Gemini, using no agent framework. Every AI step is validated, traced and covered by evals.

> **The safety rule behind the whole project:** the AI can read, suggest and explain. Code checks, calculates and executes. A human approves every write.

| | |
|---|---|
| **Status** | Mini 1 (Ticket Triage Agent) ✅ · Mini 2 (Knowledge Assistant) ✅ · Mini 3 (Combined Ops Assistant) 🔜 planned |

---

## Contents

- [For everyone: what is this?](#for-everyone-what-is-this)
- [Features](#features)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Key technical decisions](#key-technical-decisions)
- [Evals and results](#evals-and-results)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [API endpoints](#api-endpoints)
- [Getting started](#getting-started)
- [Scripts](#scripts)
- [Safety and limits](#safety-and-limits)
- [Roadmap](#roadmap)
- [What I learned](#what-i-learned)

---

## For everyone: what is this?

**ElectroNest** is a made-up Indian online electronics shop. Its support team gets messages like:

> *"bhai mera order kab aayega?? O020 order kiya tha 11 din pehle. Rahul, C002"*
> ("Bro, when will my order arrive?? I ordered O020 11 days ago.")

Normally, someone has to work out who wrote it, look up the order, payment and earlier tickets in an admin panel, remember the shipping rules, decide what to do and type a ticket. Policy questions ("Is a laptop with a dead battery covered after 8 months?") mean digging through PDFs.

This project does that groundwork:

1. **Ticket Triage:** paste a message. The AI reads it, checks the real database step by step, applies the company rules, and suggests an action (for example *"create a delivery ticket: O020 shipped 9 days ago, zone B is late after 7 days"*) plus a reply draft. A person clicks **Yes** or **No**. Nothing is saved without that click.
2. **Knowledge Assistant:** ask a policy question. The AI answers **only** from the company's documents and shows exactly where each fact came from ("Warranty Policy, p.2, §3.1"). If the documents don't cover it, it says *"I couldn't find this in our policies"* instead of guessing.

**Why it can be trusted:** the AI has no direct database access, cannot create or change anything, cannot invent IDs, and doesn't do the business-rule maths (code does). Every step it took is shown on screen.

---

## Features

### 🎫 Ticket Triage Agent (Mini 1)
- **Structured extraction:** free text (English or Hinglish) → validated JSON (customer, order, category, priority, sentiment, needs-human).
- **Seven read-only tools:** `getCustomer`, `findCustomers`, `getCustomerOrders`, `getOrder`, `checkOrderPolicy`, `getPayment`, `getCustomerTickets`.
- **Custom agent loop:** multi-step tool use with step, time, fan-out and repeat limits.
- **Business rules in code:** return and warranty windows, delivery delays, premium priority bump, ownership checks, forced escalation for safety issues.
- **Human-in-the-loop:** server-stored proposals, explicit confirm/reject, idempotent ticket creation, 30-minute expiry.
- **Transparent UI:** extraction panel, tool trace, applied rules, usage stats, and a follow-up chat.

### 📚 Knowledge Assistant (Mini 2)
- **PDF ingestion pipeline:** extract per page → clean headers, footers and tables → chunk by clause → embed → store in pgvector. Re-runnable, and free when nothing changed.
- **Semantic search:** `gemini-embedding-001` (768-d) with top-K = 5 and a calibrated similarity threshold of 0.65.
- **Grounded RAG:** answers only from retrieved sources, with citations built from stored metadata.
- **Refuses safely:** off-topic questions never reach the LLM; invented citations are removed; prompt injection inside documents is tested.
- **`/knowledge` page:** answer, clickable citation chips, and every retrieved chunk shown underneath.

---

## How it works

### Triage flow

```
Customer message
   │
   ▼  ① Extract (structured output + Zod + retry once)
{ customer_id: "C002", order_id: "O020", category: "delivery", priority: "medium", ... }
   │
   ▼  ② Gate: unreadable? → escalate_to_human
   ▼  ③④ Agent loop with read-only tools (the LLM decides, the backend executes)
getCustomer(C002) → getOrder(O020) → checkOrderPolicy(O020) → getCustomerTickets(C002) → submitTriage
   │
   ▼  ⑤ Rules in code (IDs re-checked, ownership, needs_human, premium bump)
   ▼  ⑥ Proposal stored on the server
"Create delivery ticket: O020 is 2 days late"   [Yes] [No]
   │
   ▼  Human clicks Yes → createTicket() (the only write, idempotent) → T016
```

### Knowledge flow

```
INGEST (offline)  PDF/MD → text per page → clean → chunk by clause → embed (768-d) → document_chunks (pgvector)
ASK   (online)    question → embed → top-5 with score ≥ 0.65
                    ├─ none → "I couldn't find this in our policies."   (no LLM call)
                    └─ some → grounded prompt [S1..S6] → Gemini JSON → check citations → answer + sources
```

---

## Architecture

```mermaid
flowchart LR
    U[Support agent] --> FE[Next.js frontend<br/>/triage · /knowledge]
    FE -- HTTP JSON via lib/api.ts --> BE[Express API]
    subgraph BE[Express backend: all AI logic]
        EX[ticket-extractor<br/>structured output]
        SA[support-agent<br/>tools + agent loop]
        TR[triage<br/>rules + human approval]
        KN[knowledge<br/>ingest + search + RAG]
        CORE[core: env · llm · structured-output · prisma · vector]
        TR --> EX
        TR --> SA
    end
    CORE -- only file importing the SDK --> G[(Google Gemini<br/>LLM + embeddings)]
    BE -- Prisma / raw vector SQL --> DB[(PostgreSQL + pgvector<br/>business data + document_chunks)]
```

**Module rules:** one folder per module (`schema`, `prompt`, `service`, `routes`, `README`). Base modules never import each other; only connector modules (`triage`, later `assistant`) do. Only `*.routes.ts` imports Express, so services are plain functions that evals call directly. Only `core/llm.ts` imports the Gemini SDK.

---

## Key technical decisions

| Decision | Why |
|---|---|
| **Own TypeScript agent loop, no framework** | To understand agents from first principles: a loop with limits |
| **Zod at every boundary** (request → LLM output → tool args → SQL rows) | Never trust model output; one schema gives types, validation and the JSON Schema for the model |
| **Retry once with the validation error** | Fixes most model slips without runaway cost |
| **Closed, read-only tool registry with ownership checks** | The LLM proposes; the backend validates and executes; no cross-customer leaks |
| **Business rules computed in code** (`checkOrderPolicy`, `triage.rules.ts`) | LLMs explain rules, they don't calculate dates or windows |
| **No write tools; human confirm with idempotency** | AI can't change data; double clicks never duplicate tickets |
| **Single LLM wrapper (`core/llm.ts`)** with retries on 429/5xx | A provider swap is one file; transient errors recover |
| **pgvector inside the existing Postgres** | One database; enough for the knowledge base; no extra service |
| **Chunk by clause + context prefix** | Natural units of meaning, better embeddings, precise citations |
| **Threshold checked in code before the LLM** | Out-of-scope questions cost nothing and can't hallucinate |
| **Citations built from metadata** | The model can't invent a page or section |
| **Temperature 0 + recorded evals** | Repeatable behaviour and honest scores |

---

## Evals and results

| Suite | Type | Result |
|---|---|---|
| Ticket extraction (20 cases, English + Hinglish + injection) | Real model | 18–19/20 across runs |
| Order policy rules | Offline | 17/17 |
| Retrieval (20 cases) | Real embeddings + DB | **19/20** (bar ≥ 18) · hit@5 1.00 · recall@5 1.00 · MRR 0.69 · out-of-scope 3/3 empty |
| RAG answers (20 cases) | Real model + DB | **19/20** (bar ≥ 17) · out-of-scope 3/3 · injection 1/1 |
| Knowledge offline + DB tests | Offline / DB | search 27/27 + 6/6 · RAG 26/26 + 6/6 |

Triage (14 scenario cases) and support-agent (tool-choice and multi-step) eval suites check the action, verified IDs and required tool calls. Offline tests script the model, so the loop, guards, rules and confirm logic are tested with no API calls.

**Rules followed:** pass bars set before running · never lower a bar to pass · every bug found by hand becomes a case · rerun earlier evals when shared code or a prompt changes.

---

## Tech stack

| Area | Technology |
|---|---|
| Frontend | Next.js 16, React 19, Tailwind CSS 4, TypeScript |
| Backend | Node.js, Express 5, TypeScript (strict) |
| Database | PostgreSQL (Supabase) via Prisma 7, pgvector |
| AI | Google Gemini via `@google/genai` (chat + `gemini-embedding-001`) |
| Validation | Zod 4 |
| PDF extraction | unpdf |
| Testing | `node --test` via `tsx`, custom eval runners |
| Dev | `concurrently` to run both apps with one command |

---

## Project structure

```text
.
├── backend/
│   ├── prisma/                 schema, migrations (incl. pgvector), seed data, seed script
│   ├── src/
│   │   ├── core/               env · llm (only Gemini file) · structured-output · prisma · vector
│   │   └── modules/
│   │       ├── ticket-extractor/   structured output
│   │       ├── support-agent/      tools/ · agent-loop · tool-executor · trace
│   │       ├── triage/             service · rules · proposal-store · create-ticket
│   │       └── knowledge/          ingest/ · chunk-store · knowledge.service · rag.*
│   ├── evals/                  one folder per module
│   └── scripts/                try-*, check-*, ingest
├── frontend/src/
│   ├── app/                    / · /triage · /knowledge
│   ├── components/             triage/* · knowledge/*
│   └── lib/api.ts              the only file that calls the backend
├── knowledge-base/             FACTS.md · refund/return/shipping/warranty PDFs · NestBook manual · faq.md
└── docs/                       PROJECT-OVERVIEW.md · END-TO-END-EXAMPLE.md
```

---

## API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Backend health check |
| `POST` | `/api/extract` | Message → structured ticket fields |
| `POST` | `/api/agent/chat` | Support agent chat (tools + loop) |
| `POST` | `/api/triage` | Full triage → server-side proposal |
| `POST` | `/api/triage/:triageId/confirm` | Create the ticket after human approval (idempotent) |
| `POST` | `/api/triage/:triageId/reject` | Reject the proposal |
| `POST` | `/api/knowledge/search` | Semantic search over policy chunks |
| `POST` | `/api/knowledge/ask` | RAG answer with citations |

**Response conventions:** bad input → `400 { error: [zod issues] }` · AI couldn't do it → `200 { ok: false, reason }` · bug → `500 { error: "Internal server error" }` (no stack traces). Agent responses always include `trace[]`.

---

## Getting started

**Prerequisites:** Node.js 20+, a PostgreSQL database with the `vector` extension available (Supabase works), and a Google Gemini API key.

**1. Environment:** create `backend/.env` from `backend/.env.example`:

```env
PORT=4000
FRONTEND_URL=http://localhost:3000
GEMINI_API_KEY=your_key
GEMINI_MODEL=your_gemini_model
EMBEDDING_MODEL=gemini-embedding-001
DATABASE_URL=your_postgres_url
DIRECT_URL=your_direct_postgres_url
```

and `frontend/.env.local`:

```env
NEXT_PUBLIC_API_URL=http://localhost:4000
```

**2. Install:**

```bash
npm install && npm install --prefix backend && npm install --prefix frontend
```

**3. Database and data:**

```bash
npm run db:migrate --prefix backend
```

```bash
npm run db:seed --prefix backend
```

```bash
npm run kb:ingest --prefix backend
```

**4. Run both apps:**

```bash
npm run dev
```

Open `http://localhost:3000` → **Triage** (`/triage`) or **Knowledge** (`/knowledge`).

---

## Scripts

Run from `backend/` (or add `--prefix backend` from the root).

| Script | What it does |
|---|---|
| `dev` · `build` · `start` | Run, compile, start the API |
| `db:migrate` · `db:reset` · `db:seed` | Prisma migrations and deterministic seed data |
| `eval:extract` | Extraction eval (real model) |
| `test:agent` · `eval:agent` · `try:agent` | Agent loop tests, evals, manual try |
| `test:triage` · `eval:triage` · `check:confirm` | Triage offline tests, real-model eval, DB confirm check |
| `kb:ingest` · `kb:inspect` | Load the knowledge base · inspect extraction, cleaning and chunks |
| `try:policies -- "<q>"` · `try:ask -- "<q>"` | Try search / RAG from the terminal |
| `test:search` · `test:rag` (`:db`) | Knowledge offline / DB tests |
| `eval:retrieval` · `eval:answers` | Retrieval and answer evals (real model) |

---

## Safety and limits

- The model never receives credentials or runs SQL; it only proposes calls to predefined read-only tools.
- Tool arguments are Zod-validated before reaching Prisma; tools enforce customer ownership.
- Ticket creation happens only through the confirm endpoint, from the server's own copy of the proposal.
- Customer text and document text are treated as data, not instructions (injection cases are in the evals).
- Logs redact PII; secrets live only in `backend/.env`; CORS allows only the frontend URL.
- **Known limits:** no authentication or authorization yet (run locally as a demo); proposals are in memory (lost on restart, single instance only); the Gemini free tier limits how often live evals can run.

---

## Roadmap

**Mini 3: Combined Ops Assistant**
- `searchPolicies` becomes a tool for the existing agent → answers that combine live data **and** policy, with citations.
- Conversation memory (short-term) and useful-fact memory (long-term), not raw transcripts.
- One `/assistant` page with chat, tool trace, citations and confirm-before-write.
- Persistent proposals and sessions (Redis or DB).
- Target question: *"Find premium customers with unresolved tickets who haven't ordered in 90 days, and tell me what our refund policy says about their latest orders."*

**Later:** authentication, deployment (Vercel + Render), Docker, monitoring, a second LLM provider behind `core/llm.ts`.

---

## What I learned

- **An LLM is a component, not the application.** My code owns the data, tools, rules, permissions and execution; the model decides what might be needed.
- **Structured output:** schema design, validation, retry-with-feedback, and why a valid shape isn't the same as true content.
- **Tool calling and agents:** the model only proposes; an agent is a loop with hard limits and named failure modes.
- **Human-in-the-loop:** server-owned proposals and idempotent writes.
- **Embeddings, pgvector and semantic search:** PDF extraction pitfalls, cleaning, chunking, metadata, top-K and thresholds.
- **RAG:** grounded prompts, code-built citations, and saying "I don't know".
- **Evals:** offline vs real-model testing; retrieval vs answer evals; *a wrong answer with the right chunks is a prompt problem, with the wrong chunks it's a retrieval problem*.
- **Guard rails belong in code.** Prompts make mistakes rare; code makes them impossible.

---

**Author:** Suraj Agrawal · Built as Phase 2 of a self-directed AI engineering roadmap. All customer data is fictional.
