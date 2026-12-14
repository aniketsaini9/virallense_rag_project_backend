# Receipts — chat with your documents, and check every answer

Upload your own PDFs, Word files, text or Markdown, then ask questions. Every answer comes with
**the exact quote and page it came from**, and the server verifies that quote exists in your
document before showing it. If it can't be verified, you get "I couldn't find that", not a guess.

> A wrong answer is worse than no answer. That sentence drove most of the design below.

| Verified answer with quote + page | "How did RAG find this answer?" |
|---|---|
| ![answer](docs/screenshots/05-answer.png) | ![inspector](docs/screenshots/08-inspector.png) |

| Refuses instead of guessing | Table lookup | Delete receipt |
|---|---|---|
| ![refused](docs/screenshots/09-refused.png) | ![table](docs/screenshots/10-table-answer.png) | ![delete](docs/screenshots/11-delete-receipt.png) |

| Admin console (accounts, counts, audit log; no document content) |
|---|
| ![admin](docs/screenshots/13-admin-disabled-audit.png) |

## Run it

Needs Docker. One command:

```bash
docker compose up --build
```

Open <http://localhost:3000>, create an account, drop in a file (`sample-data/` has five to try).
First build takes a few minutes (it downloads the embedding model into the image once).

**Try the admin role.** Set `ADMIN_EMAILS=you@example.com` in `.env` (or inline:
`ADMIN_EMAILS=you@example.com docker compose up --build`) and sign up with that address. It becomes an
administrator and gets an **Admin** page. Everyone else is a member.

**LLM key (optional).** Copy `.env.example` to `.env` and set one of `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`. With no key the app still runs in a clearly
labelled **extractive mode** that returns verbatim sentences instead of writing an answer. No secret
is in the repo; `.env` is git-ignored.

Without Docker: `docker compose up -d postgres`, then `npm i && npm run dev` in `backend/` and
`frontend/`. Tests (115): `cd backend && npm test` (needs the Postgres container). Live end-to-end check
against a running stack: `npm run eval` in `backend/`. A real-world walkthrough that uploads the actual
`sample-data/` files as two accounts and asks real questions: `npm run real-world` — worked examples
(question → verified answer → source) are in [docs/USE_CASES.md](docs/USE_CASES.md).

## How it works

```
upload ─► extract text (layout-aware) ─► chunk (tables kept whole) ─► embed locally ─► Postgres
ask ─► embed question ─► vector search + keyword search ─► RRF merge ─► relevance gate
    ─► LLM answers as JSON {answer, citations[{source, quote}]} ─► server verifies every quote ─► UI
```

- **pgvector in Postgres, no LangChain/LlamaIndex.** Embeddings (all-MiniLM-L6-v2, 384 dims, run
  locally via ONNX) are stored in a pgvector `vector` column; cosine similarity is Postgres' `<=>`
  operator, computed in SQL (`backend/src/services/retrieval.ts`). Search is exact — no ANN index —
  which is lossless and simple for a personal library, and it adds no npm dependency (just the
  extension). Keyword search uses Postgres full-text search; the two rankings are merged with
  Reciprocal Rank Fusion. Keyword search matters: part numbers like `AC-1038` mean nothing to an
  embedding model.
- **Documents never leave the box to be indexed.** Only the few retrieved passages go to the LLM.
- **Tables.** PDF text is rebuilt from glyph positions: lines → cells → tables, multi-page tables
  merged, header row repeated in every table chunk, so "price of AC-1033" finds the right row.
- **Citations are checked, not trusted.** The model must return verbatim quotes. The server
  normalises and searches for each quote in the cited passage (`services/verify.ts`), re-attributes
  it to the right source/page, drops unverified `[n]` markers, and flags numbers/URLs in the answer
  that appear nowhere in the evidence. Outcomes: *answered*, *refused*, or *unverified*.
- **Refuse early.** If the best cosine is below `MIN_COSINE` and no keyword matches, the LLM is not
  called at all ("no model call" in the UI).

### The brief's concerns, one by one

| Concern | What the code does |
|---|---|
| Wrong answers | Verbatim quote verification, relevance gate, refusals, ungrounded-figure check |
| Privacy | Every SQL query is scoped by `user_id`; other users' documents return 404; Origin/CSRF guard, httpOnly cookie, bcrypt, rate limits |
| Old version answering | New upload with the same file family (`policy.pdf` → `policy-v2.pdf`, or an explicit "replaces") retires the old one in the same transaction; its vectors are deleted. A DB unique index allows one live version per family. Restorable from the UI |
| Long PDFs with tables | Layout extraction above; ~800-char chunks; tables never mixed with prose |
| Documents written by others | Upload-time scan flags instructions aimed at an AI; flagged paragraphs are replaced with a placeholder before the model sees them; passages are fenced with a per-request random nonce and the system prompt treats them as data; UI renders answers as plain text (no links/images/markdown) |
| Delete means gone | One transaction removes document, chunks/vectors, and chats that used it; then the file is deleted and the server **re-queries** and shows a receipt of what remains (it should say 0). Account deletion cascades |

### Roles (RBAC)

Two roles, `member` and `admin`, defined as a permission table in `backend/src/services/rbac.ts`.
Routes ask "does this role grant `users:update`?", never "is this an admin?".

| Permission | member | admin |
|---|:-:|:-:|
| `documents:manage_own`, `chat:use_own` | yes | yes |
| `users:read`, `users:update`, `users:delete`, `stats:read`, `audit:read` | | yes |
| read **anyone's** documents, passages or chats | **no** | **no** |

- **Admins manage accounts; they cannot read content.** That permission does not exist and no route
  does it. This keeps the brief's "nobody else should ever see my documents" true even for the operator
  of the app (the operator with database access is a different matter, see risks). A test asserts it.
- **Checked on every request, from the database.** Role and disabled-state are not trusted from the
  token, so demoting or disabling an account applies on the very next request. This also closes the
  "sessions can't be revoked" gap for disabled accounts.
- **Nobody picks their own role.** Signup ignores any `role` field. Admins come from `ADMIN_EMAILS`
  (at signup, or promoted at boot) or are promoted by another admin.
- **Guard rails.** An admin can't change, disable or delete themselves; the last active admin can't
  be deleted; deleting another account needs the account's email typed in.
- **Audit log** of role changes, disable/enable, deletions and bootstrap. It stores ids and codes
  only, so deleting an account leaves no email or content behind (it shows as "deleted account").

### Things added to stand out

- **Retrieval inspector** on every answer: question, passages searched, scores, which ranker found each.
- **Exact page in every citation**, even when a chunk spans two pages.
- **Click a source to open the original PDF at the cited page**, quote highlighted in the text view.
- **Role-based admin console** with usage counts and an audit log, and no way to read content.
- **Delete receipt** and **version history with restore**.
- **Safety dialog** that tells you which uploaded file contains suspicious instructions and where.
- Works with zero API keys (extractive mode), and with four providers behind one small interface.

## Decisions and trade-offs

Longer reasoning in [docs/DECISIONS.md](docs/DECISIONS.md). The ones I'd defend hardest:

1. **Verify citations on the server, refuse otherwise.** Costs some recall (a correct answer with a
   paraphrased quote is shown as unverified), buys the property the brief cares most about.
2. **Local embeddings + Postgres/pgvector, exact search.** Simple, private, no extra service — the
   `vector` column and `<=>` operator live in the same database. Fine to tens of thousands of chunks
   per user; see risks.
3. **Quarantine suspicious text instead of trusting the model to ignore it.** Defence in depth: the
   scan, the quarantine, the fencing and the quote check each cover a gap in the others.
4. **In-process ingestion queue**, not Redis/BullMQ. One fewer moving part; documents stuck in
   `processing` are recovered at boot.

## Not built, and why

- **OCR.** Scanned PDFs are rejected with a clear message rather than indexed as empty text.
- **Reranker / query rewriting / multi-hop.** Would help recall; verification would still be needed. Cut for time.
- **Streaming answers.** The answer is verified before it is shown, which needs the complete reply.
- **Sharing documents between users, teams/organisations, custom roles, password reset, email verification.** (Roles are only member/admin and are about account management.)
- **Resumable uploads, virus scanning, per-user storage quotas.**
- **Hosted deployment.** Docker compose only.

## Biggest risks

- **Exact vector search** scans every embedding for the user's ready documents per question (via
  pgvector's `<=>`, in SQL). There is no ANN index — a dimension-agnostic `vector` column cannot
  carry an HNSW/IVFFlat index — so it will slow down well before it breaks; pin one embedding model
  and add an index to scale.
- **Table detection is heuristic** (gaps in x-position). Wrapped cells in non-header rows, rotated
  or borderless tables can be mis-split. Tables that read badly are the likeliest source of wrong answers.
- **Injection scan is pattern-based.** It will miss a cleverly phrased attack; the other layers
  limit damage, none is a guarantee. A document can also simply *state* something false; verification
  proves the quote is in the document, not that the document is right.
- **Embedder reads ~256 tokens**, so very long passages are truncated in the vector (keyword search still sees them).
- **Conflicting versions** across differently named files are not detected; only same-family renames are.
- **Admin bootstrap trusts an unverified email.** Whoever registers an `ADMIN_EMAILS` address first gets the role (no email verification). Register it immediately after first start.
- **Operator access is not role-limited.** Someone with database or disk access can read everything; documents are not encrypted at rest.
- **JWT sessions can't be revoked** before expiry (except for disabled or deleted accounts, which are rejected at once); the in-process queue loses in-flight work on a crash (and recovers it on boot).
- **Delete removes any chat turn that touched the document**, deliberately broad (privacy over history).
- **Extractive mode isn't reasoning**; it quotes, it can't combine facts.

## Layout

```
backend/   Express + TypeScript   src/services/{extract,chunking,embeddings,vector,retrieval,llm,verify,safety,ingestion,...}
frontend/  Next.js + Tailwind     app/, components/{chat,documents,ui,layout}
sample-data/  five test documents (versions, table contract, injection, scanned)
docs/      DECISIONS, AI_SETUP, screenshots
```

AI setup: [`CLAUDE.md`](CLAUDE.md), [`.cursor/rules/`](.cursor/rules/receipts.mdc), four project skills in [`.claude/skills/`](.claude/skills) (`verify-rag`, `privacy-audit`, `change-roles`, `add-document-format`), the main prompt, and one real case where the AI was wrong: [docs/AI_SETUP.md](docs/AI_SETUP.md).
