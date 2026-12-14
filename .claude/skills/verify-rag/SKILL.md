---
name: verify-rag
description: Use after any change to extraction, chunking, retrieval, the prompt, verification or ingestion in Receipts. Runs the unit tests and the live end-to-end eval and says what was and was not proven.
---

# Verify a RAG change

A change to the pipeline is not done until it has been checked against the real stack. A fake
embedder and a scripted model hide exactly the bugs that matter here (see docs/AI_SETUP.md).

1. Start Postgres: `docker compose up -d postgres` (the tests use database `receipts_test` on the same server).
2. Unit + integration tests: `cd backend && npm test`. All must pass. Do not edit a test to make it pass without saying why.
3. Start the stack (`docker compose up -d --build`, or `npm run dev` in backend/ and frontend/) and run the live eval:
   `cd backend && npm run eval`. It uploads `sample-data/`, then checks: versioning, injection flag,
   paraphrase, table row lookups (incl. second page), clause lookup, injected-instruction document,
   three kinds of out-of-scope question, account deletion. All 14 must pass.
4. If an answer is wrong or refused unexpectedly, do not tweak the prompt first. Call `POST /api/retrieve`
   (no LLM) or open "How did RAG find this answer?" in the UI. Decide: was the passage never retrieved
   (extraction, chunking, ranking), retrieved but gated, or retrieved and mis-answered (prompt/verify)?
5. Chunk settings only apply to newly uploaded documents: re-upload before comparing.
6. Report plainly: which commands ran, results, and anything not exercised (e.g. a provider with no key set).

The eval needs an LLM key for the answer checks. With no key the app runs in labelled extractive mode;
say that the generation checks were not exercised.
