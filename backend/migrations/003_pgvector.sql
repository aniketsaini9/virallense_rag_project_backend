-- Move embeddings out of a raw `bytea` column and into pgvector, so similarity search runs inside
-- Postgres (the cosine-distance operator `<=>`) instead of a hand-written loop in TypeScript.
--
-- The column is an UNCONSTRAINED `vector` (no fixed dimension) on purpose: the production model
-- all-MiniLM-L6-v2 is 384-dim, the deterministic test embedder is 4096-dim, and EMBEDDING_MODEL is
-- configurable. pgvector requires both sides of a comparison to share a dimension, and every chunk
-- and query for one user come from the same model (retrieval is scoped by d.embedding_model), so
-- this is safe. Exact search needs no dimension; an ANN index (HNSW/IVFFlat) would, so there is
-- none yet — for personal libraries the exact scan is fast and loses no recall. See docs/DECISIONS.md.
CREATE EXTENSION IF NOT EXISTS vector;

-- Old embeddings were raw Float32 bytes and cannot be cast to `vector` in place. Drop the existing
-- chunks and put any live document back in the ingestion queue so it is re-embedded from its stored
-- file at startup (IngestionQueue.recover). On a fresh install both statements affect zero rows.
DELETE FROM chunks;
UPDATE documents
   SET status = 'queued', stage = 'Waiting to start', progress = 0, total_chunks = 0, updated_at = now()
 WHERE status = 'ready';

ALTER TABLE chunks DROP COLUMN embedding;
ALTER TABLE chunks ADD COLUMN embedding vector NOT NULL;
