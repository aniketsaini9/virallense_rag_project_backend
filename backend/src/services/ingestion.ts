import fs from "node:fs/promises";
import path from "node:path";
import type { AppContext } from "../context.js";
import { withTransaction } from "../db.js";
import { estimateTokens } from "../lib/text.js";
import { chunkBlocks } from "./chunking.js";
import { embedInBatches } from "./embeddings.js";
import { detectFileKind, extractDocument, ExtractionError } from "./extract/index.js";
import { scanChunks } from "./safety.js";
import { toVectorLiteral } from "./vector.js";

/**
 * Ingestion pipeline:  file -> extract text (pages, tables) -> chunk -> embed -> scan -> store.
 *
 * Runs in the background, one document at a time, so an upload returns immediately and a long
 * PDF cannot stall the API. The queue is in-process on purpose (see docs/DECISIONS.md): it is
 * recovered from the database at startup, so a restart never loses or strands a document.
 */
export class IngestionQueue {
  private pending: string[] = [];
  private running: Promise<void> | null = null;

  constructor(private readonly ctx: () => AppContext) {}

  enqueue(documentId: string): void {
    if (!this.pending.includes(documentId)) this.pending.push(documentId);
    this.running ??= this.drain();
  }

  /** Re-queue anything a previous process left unfinished. */
  async recover(): Promise<number> {
    const { rows } = await this.ctx().db.query("SELECT id FROM documents WHERE status IN ('queued','processing') ORDER BY created_at");
    rows.forEach((row) => this.enqueue(row.id));
    return rows.length;
  }

  /** Resolves when the queue is empty (used by tests and the eval script). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.length > 0) {
        const id = this.pending.shift()!;
        await this.process(id);
      }
    } finally {
      this.running = null;
    }
  }

  private async setStage(documentId: string, stage: string, progress: number): Promise<void> {
    await this.ctx().db.query("UPDATE documents SET status = 'processing', stage = $2, progress = $3, updated_at = now() WHERE id = $1", [
      documentId,
      stage,
      progress,
    ]).catch(() => undefined); // progress update is best-effort; a dropped connection retries on the next query
  }

  private async process(documentId: string): Promise<void> {
    const ctx = this.ctx();
    const { db, config, embedder } = ctx;
    const found = await db.query("SELECT id, user_id, filename, family_key, stored_path FROM documents WHERE id = $1", [documentId]);
    const doc = found.rows[0];
    if (!doc) return; // deleted while waiting

    const started = Date.now();
    try {
      await this.setStage(documentId, "Reading file", 3);
      const buffer = await fs.readFile(doc.stored_path);
      const kind = detectFileKind(buffer, doc.stored_path);
      if (!kind) throw new ExtractionError("This file type is not supported.");

      // 1. Extract. For PDFs this rebuilds lines, paragraphs and tables from glyph positions.
      let lastReported = 0;
      const extracted = await extractDocument(kind, buffer, {
        maxPages: config.maxPages,
        onProgress: (page, total) => {
          const progress = 3 + Math.round((page / total) * 22);
          if (progress > lastReported && page % 5 === 0) {
            lastReported = progress;
            void this.setStage(documentId, `Extracting text (page ${page} of ${total})`, progress);
          }
        },
      });

      // 2. Chunk.
      await this.setStage(documentId, "Splitting into passages", 26);
      const chunks = chunkBlocks(extracted.blocks, { targetChars: config.chunkTargetChars, overlapChars: config.chunkOverlapChars });
      if (chunks.length === 0) throw new ExtractionError("No text could be extracted from this file.");

      // 3. Scan for prompt-injection text. Flagged chunks are kept but marked.
      const findings = scanChunks(chunks.map((chunk) => ({ index: chunk.index, pageStart: chunk.pageStart, content: chunk.content })));
      const flagged = new Set(findings.map((finding) => finding.chunkIndex));

      // 4. Embed. The document title is prepended so "what does the Northwind policy say" can match.
      const title = doc.filename.replace(/\.[^.]+$/, "");
      const vectors = await embedInBatches(
        embedder,
        chunks.map((chunk) => `${title}\n${chunk.content}`),
        (done, total) => void this.setStage(documentId, `Indexing passages (${done} of ${total})`, 28 + Math.round((done / total) * 62)),
      );

      // 5. Store everything and make this version live, atomically.
      await this.setStage(documentId, "Saving", 92);
      const superseded = await withTransaction(db, async (client) => {
        const stillThere = await client.query("SELECT 1 FROM documents WHERE id = $1 FOR UPDATE", [documentId]);
        if (stillThere.rowCount === 0) return null; // deleted while processing

        await client.query("DELETE FROM chunks WHERE document_id = $1", [documentId]);
        for (let start = 0; start < chunks.length; start += 100) {
          const batch = chunks.slice(start, start + 100);
          const values: unknown[] = [];
          const placeholders = batch.map((chunk, i) => {
            const o = i * 10;
            values.push(documentId, doc.user_id, chunk.index, chunk.pageStart, chunk.pageEnd, chunk.kind, chunk.content, JSON.stringify(chunk.spans), toVectorLiteral(vectors[start + i]!), flagged.has(chunk.index));
            // $…9 is the embedding, cast from pgvector's text format into the `vector` column.
            return `($${o + 1},$${o + 2},$${o + 3},$${o + 4},$${o + 5},$${o + 6},$${o + 7},$${o + 8},$${o + 9}::vector,$${o + 10})`;
          });
          await client.query(
            `INSERT INTO chunks (document_id, user_id, chunk_index, page_start, page_end, kind, content, page_spans, embedding, flagged) VALUES ${placeholders.join(",")}`,
            values,
          );
        }

        // The previous live version of this family stops being searchable and loses its chunks:
        // "answers never come from the old version" is then true by construction, not by a filter.
        const old = await client.query(
          "UPDATE documents SET status = 'superseded', stage = NULL, progress = 100, total_chunks = 0, superseded_at = now(), updated_at = now() WHERE user_id = $1 AND family_key = $2 AND status = 'ready' AND id <> $3 RETURNING id",
          [doc.user_id, doc.family_key, documentId],
        );
        if (old.rowCount) await client.query("DELETE FROM chunks WHERE document_id = ANY($1)", [old.rows.map((row) => row.id)]);

        await client.query(
          `UPDATE documents SET status = 'ready', stage = NULL, progress = 100, error = NULL, total_pages = $2, total_chunks = $3,
             table_count = $4, empty_pages = $5, embedding_model = $6, safety_findings = $7, ready_at = now(), updated_at = now()
           WHERE id = $1`,
          [documentId, extracted.pages, chunks.length, extracted.tableCount, extracted.emptyPages, embedder.model, JSON.stringify(findings.slice(0, 25))],
        );
        return old.rowCount ?? 0;
      });

      if (superseded === null) {
        await fs.rm(doc.stored_path, { force: true });
        return;
      }
      console.log(
        `[ingest] ${doc.filename}: ${extracted.pages} pages, ${chunks.length} chunks (${estimateTokens(chunks.map((c) => c.content).join(""))} tokens), ${findings.length} safety findings, ${((Date.now() - started) / 1000).toFixed(1)}s`,
      );
    } catch (error) {
      await this.fail(documentId, error);
    }
  }

  private async fail(documentId: string, error: unknown): Promise<void> {
    const message =
      error instanceof ExtractionError
        ? error.message
        : "Processing failed unexpectedly. Try uploading the file again; if it keeps failing, the file may be damaged.";
    if (!(error instanceof ExtractionError)) console.error(`[ingest] ${documentId} failed:`, error);
    // A failed document must never look usable: it has no live chunks and status 'failed'.
    await this.ctx()
      .db.query(
        "UPDATE documents SET status = 'failed', stage = NULL, progress = 0, error = $2, updated_at = now() WHERE id = $1",
        [documentId, message],
      )
      .catch(() => undefined);
    await this.ctx().db.query("DELETE FROM chunks WHERE document_id = $1", [documentId]).catch(() => undefined);
  }
}

export const uploadTempDir = (uploadDir: string) => path.join(uploadDir, "_incoming");
