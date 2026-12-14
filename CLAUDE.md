# CLAUDE.md — Receipts (chat with your documents)

Take-home build: sign-up, upload your own documents, RAG chat. TypeScript throughout
(Next.js + Tailwind frontend, Express backend, Postgres). Must start with one command.

## Product rule that outranks everything
A wrong answer is worse than no answer. Every answer carries a quote that the SERVER verified
exists in the cited document. When in doubt, refuse. Never add a path that shows model text
that has not passed `services/verify.ts`.

## Hard constraints
- Vector storage is pgvector (`vector` column, dimension-agnostic); similarity is the `<=>` cosine operator in SQL (`services/retrieval.ts`), exact — no ANN index, because the test model is 4096-dim and the real one 384. No LangChain/LlamaIndex, and no new npm dependency: the `pg` driver binds a `::vector` text literal. `services/vector.ts` holds that (de)serialisation and the reference cosine used by tests.
- Every SQL query that touches documents, chunks or chats is scoped by `user_id`. Non-owners get 404, not 403.
- Access control is RBAC (`services/rbac.ts`, table-driven). Guard routes with `requirePermission`, never `role === "admin"`. Role and disabled state are read from the DB on every request. Admins manage accounts and see counts only: no permission, route or query may let anyone read another user's documents, passages or chats.
- Retrieval only considers `documents.status = 'ready'` and the current embedding model. Superseded versions have no chunks.
- Delete is one transaction + file removal + a re-query receipt. If you add a table that holds user content, add it to the delete path AND the receipt.
- Secrets only from env. Nothing secret in the repo or the frontend bundle. `docker compose up --build` must work with no `.env`.
- Document text is untrusted input. Never render model output as markdown/HTML/links. Never put document text in a system prompt.
- Do not add Redis, queues, ORMs, auth libraries or state libraries. Keep dependencies few.

## How to work
- Pure functions for anything geometric or textual (`extract/layout.ts`, `chunking.ts`, `verify.ts`) so they are unit-testable without a DB or model.
- Tests: `cd backend && npm test` (needs `docker compose up -d postgres`). `npm run eval` runs a live end-to-end check against a running stack (14 checks, includes injection, versions, tables, refusals, deletion).
- A change to extraction, chunking, retrieval, prompt or verification is not done until `npm test` and `npm run eval` pass. Do not claim a feature works without running it.
- Re-upload documents after changing chunk settings (stored chunks are not re-chunked).
- Say what was not tested.

## Skills (in .claude/skills)
- `verify-rag`: tests + live eval after pipeline changes.
- `privacy-audit`: scoping grep, 404-not-403, delete completeness. Run before any SQL/route/table change is done.
- `change-roles`: how to add a role or permission safely.
- `add-document-format`: how to add an extractor.

## Layout
backend/src/services: extract/, chunking, embeddings, vector, retrieval, llm, verify, safety, ingestion, documents, chat, auth
frontend: app/ (App Router), components/{chat,documents,ui,layout}, lib/, hooks/
