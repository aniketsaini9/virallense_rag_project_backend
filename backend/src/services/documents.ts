import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { withTransaction, type Db } from "../db.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import type { AppContext } from "../context.js";
import { MIME_BY_KIND, type FileKind } from "./extract/index.js";
import type { SafetyFinding } from "./safety.js";

export interface DocumentDto {
  id: string;
  filename: string;
  familyKey: string;
  version: number;
  /** "live" = used for answers. superseded = replaced by a newer version, never used. */
  status: "queued" | "processing" | "ready" | "failed" | "superseded";
  stage: string | null;
  progress: number;
  error: string | null;
  /** PDFs have real pages; other formats are cut into sections. */
  paged: boolean;
  totalPages: number | null;
  totalChunks: number;
  tableCount: number;
  emptyPages: number[];
  sizeBytes: number;
  safetyFindings: SafetyFinding[];
  createdAt: string;
  readyAt: string | null;
  supersededAt: string | null;
}

const COLUMNS = `id, filename, family_key, version, mime_type, size_bytes, status, stage, progress, error,
  total_pages, total_chunks, table_count, empty_pages, safety_findings, created_at, ready_at, superseded_at`;

function toDto(row: any): DocumentDto {
  return {
    id: row.id,
    filename: row.filename,
    familyKey: row.family_key,
    version: row.version,
    status: row.status,
    stage: row.stage,
    progress: row.progress,
    error: row.error,
    paged: row.mime_type === MIME_BY_KIND.pdf,
    totalPages: row.total_pages,
    totalChunks: row.total_chunks,
    tableCount: row.table_count,
    emptyPages: row.empty_pages,
    sizeBytes: Number(row.size_bytes),
    safetyFindings: row.safety_findings,
    createdAt: row.created_at.toISOString(),
    readyAt: row.ready_at?.toISOString() ?? null,
    supersededAt: row.superseded_at?.toISOString() ?? null,
  };
}

/**
 * Files with the same family key are versions of one document. Strips the extension and the
 * markers people add when they save a new copy: "(1)", "copy", "-v2", "_final". It deliberately
 * does NOT strip years or other digits ("Report 2024" and "Report 2025" stay separate documents).
 */
export function familyKey(filename: string): string {
  let name = filename.replace(/\.[^.]+$/, "").toLowerCase().normalize("NFKC");
  for (let i = 0; i < 3; i++) {
    name = name
      .replace(/\s*\(\d+\)$/, "")
      .replace(/[\s_-]*copy( of)?$/, "")
      .replace(/[\s_.-]*(v|version)[\s_.-]?\d+(\.\d+)*$/, "")
      .replace(/[\s_-]*(final|latest|new|updated|revised)$/, "")
      .trim();
  }
  return name.replace(/[\s_]+/g, "-") || filename.toLowerCase();
}

/** Keep the name for display only: no directories, control characters or absurd length. */
export function cleanFilename(original: string): string {
  const base = path.basename(original.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (base || "document").slice(0, 200);
}

export const sha256 = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");

export async function listDocuments(db: Db, userId: string): Promise<DocumentDto[]> {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM documents WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);
  return rows.map(toDto);
}

export async function getDocument(db: Db, userId: string, documentId: string): Promise<DocumentDto> {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM documents WHERE id = $1 AND user_id = $2`, [documentId, userId]);
  if (!rows[0]) throw notFound("Document not found");
  return toDto(rows[0]);
}

export async function getStoredPath(db: Db, userId: string, documentId: string): Promise<{ path: string; filename: string; mime: string }> {
  const { rows } = await db.query("SELECT stored_path, filename, mime_type FROM documents WHERE id = $1 AND user_id = $2", [documentId, userId]);
  if (!rows[0]) throw notFound("Document not found");
  return { path: rows[0].stored_path, filename: rows[0].filename, mime: rows[0].mime_type };
}

export interface CreateResult {
  document: DocumentDto;
  /** The version that will be replaced once this one finishes processing, if any. */
  replacing: { id: string; version: number } | null;
}

export async function createDocument(
  ctx: AppContext,
  input: { userId: string; originalName: string; kind: FileKind; buffer: Buffer; replacesId?: string },
): Promise<CreateResult> {
  const { db, config } = ctx;
  const { userId, kind, buffer } = input;
  const filename = cleanFilename(input.originalName);
  const hash = sha256(buffer);

  const duplicate = await db.query(
    "SELECT filename, version, status FROM documents WHERE user_id = $1 AND sha256 = $2 AND status IN ('queued','processing','ready') LIMIT 1",
    [userId, hash],
  );
  if (duplicate.rows[0]) {
    const { filename: existing, version } = duplicate.rows[0];
    throw conflict(`This exact file is already uploaded as "${existing}" (version ${version}).`, "duplicate_file");
  }

  const count = await db.query("SELECT count(*)::int AS n FROM documents WHERE user_id = $1", [userId]);
  if (count.rows[0].n >= config.maxDocumentsPerUser) {
    throw conflict(`You have reached the limit of ${config.maxDocumentsPerUser} documents. Delete some to upload more.`, "quota");
  }

  let key = familyKey(filename);
  if (input.replacesId) {
    const target = await db.query("SELECT family_key FROM documents WHERE id = $1 AND user_id = $2", [input.replacesId, userId]);
    if (!target.rows[0]) throw badRequest("The document you are replacing does not exist.");
    key = target.rows[0].family_key;
  }

  const id = randomUUID();
  const extension = kind === "pdf" ? ".pdf" : kind === "docx" ? ".docx" : ".txt";
  const directory = path.join(config.uploadDir, userId);
  const storedPath = path.join(directory, `${id}${extension}`);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(storedPath, buffer, { flag: "wx" });

  try {
    const result = await withTransaction(db, async (client) => {
      // Serialise concurrent uploads of the same family so they get distinct version numbers.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${userId}:${key}`]);
      const family = await client.query(
        "SELECT max(version) AS latest, (SELECT id FROM documents WHERE user_id = $1 AND family_key = $2 AND status = 'ready') AS ready_id FROM documents WHERE user_id = $1 AND family_key = $2",
        [userId, key],
      );
      const version = (family.rows[0].latest ?? 0) + 1;
      const inserted = await client.query(
        `INSERT INTO documents (id, user_id, filename, family_key, version, mime_type, size_bytes, sha256, stored_path, status, stage)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued','Waiting to start') RETURNING ${COLUMNS}`,
        [id, userId, filename, key, version, MIME_BY_KIND[kind], buffer.length, hash, storedPath],
      );
      let replacing: CreateResult["replacing"] = null;
      if (family.rows[0].ready_id) {
        const old = await client.query("SELECT id, version FROM documents WHERE id = $1", [family.rows[0].ready_id]);
        replacing = { id: old.rows[0].id, version: old.rows[0].version };
      }
      return { document: toDto(inserted.rows[0]), replacing };
    });
    ctx.enqueueIngestion(id);
    return result;
  } catch (error) {
    await fs.rm(storedPath, { force: true });
    throw error;
  }
}

/** Put a failed document back in the queue. */
export async function retryDocument(ctx: AppContext, userId: string, documentId: string): Promise<DocumentDto> {
  const { rows } = await ctx.db.query(
    `UPDATE documents SET status = 'queued', stage = 'Waiting to start', progress = 0, error = NULL, updated_at = now()
     WHERE id = $1 AND user_id = $2 AND status = 'failed' RETURNING ${COLUMNS}`,
    [documentId, userId],
  );
  if (!rows[0]) throw conflict("Only failed documents can be retried.");
  ctx.enqueueIngestion(documentId);
  return toDto(rows[0]);
}

/** Bring an older version back: it is re-indexed and, when ready, replaces the live one. */
export async function restoreVersion(ctx: AppContext, userId: string, documentId: string): Promise<DocumentDto> {
  const { rows } = await ctx.db.query(
    `UPDATE documents SET status = 'queued', stage = 'Waiting to start', progress = 0, error = NULL, superseded_at = NULL, updated_at = now()
     WHERE id = $1 AND user_id = $2 AND status = 'superseded' RETURNING ${COLUMNS}`,
    [documentId, userId],
  );
  if (!rows[0]) throw conflict("Only an older (superseded) version can be restored.");
  ctx.enqueueIngestion(documentId);
  return toDto(rows[0]);
}

export interface DeletionReceipt {
  documentsDeleted: number;
  filenames: string[];
  chunksDeleted: number;
  chatTurnsDeleted: number;
  conversationsDeleted: number;
  filesRemoved: number;
  /** Re-checked after the delete: nothing of the document is left in the database or on disk. */
  verifiedGone: boolean;
}

/**
 * "When I delete something, I expect it to be gone." Removes, in one transaction: the document
 * rows, their chunks and embeddings, every chat turn that read from them (answers and quotes
 * are derived from the document), and any conversation scoped only to them. Then it deletes the
 * stored files and re-queries to prove nothing remains.
 */
export async function deleteDocuments(
  ctx: AppContext,
  userId: string,
  documentId: string,
  options: { allVersions: boolean },
): Promise<DeletionReceipt> {
  const { db } = ctx;
  const target = await db.query("SELECT family_key FROM documents WHERE id = $1 AND user_id = $2", [documentId, userId]);
  if (!target.rows[0]) throw notFound("Document not found");

  const selected = options.allVersions
    ? await db.query("SELECT id, filename, stored_path FROM documents WHERE user_id = $1 AND family_key = $2", [userId, target.rows[0].family_key])
    : await db.query("SELECT id, filename, stored_path FROM documents WHERE id = $1 AND user_id = $2", [documentId, userId]);
  const ids: string[] = selected.rows.map((row) => row.id);
  const files: string[] = selected.rows.map((row) => row.stored_path);

  const counts = await withTransaction(db, async (client) => {
    const chunks = await client.query("SELECT count(*)::int AS n FROM chunks WHERE document_id = ANY($1)", [ids]);
    const turns = await client.query(
      "DELETE FROM chat_turns WHERE user_id = $1 AND id IN (SELECT turn_id FROM turn_documents WHERE document_id = ANY($2)) RETURNING id",
      [userId, ids],
    );
    // Remove the deleted ids from conversation scopes; a conversation left with nothing to search is deleted.
    await client.query(
      "UPDATE conversations SET scope = (SELECT coalesce(array_agg(s), '{}'::uuid[]) FROM unnest(scope) s WHERE s <> ALL($2::uuid[])) WHERE user_id = $1 AND scope && $2::uuid[]",
      [userId, ids],
    );
    const emptied = await client.query("DELETE FROM conversations WHERE user_id = $1 AND scope = '{}' RETURNING id", [userId]);
    await client.query("DELETE FROM documents WHERE user_id = $1 AND id = ANY($2)", [userId, ids]);
    return { chunks: chunks.rows[0].n as number, turns: turns.rowCount ?? 0, conversations: emptied.rowCount ?? 0 };
  });

  let filesRemoved = 0;
  for (const file of files) {
    await fs.rm(file, { force: true });
    if (!(await exists(file))) filesRemoved++;
  }

  const leftovers = await db.query(
    `SELECT (SELECT count(*) FROM documents WHERE id = ANY($1))
          + (SELECT count(*) FROM chunks WHERE document_id = ANY($1))
          + (SELECT count(*) FROM turn_documents WHERE document_id = ANY($1)) AS n`,
    [ids],
  );

  return {
    documentsDeleted: ids.length,
    filenames: selected.rows.map((row) => row.filename),
    chunksDeleted: counts.chunks,
    chatTurnsDeleted: counts.turns,
    conversationsDeleted: counts.conversations,
    filesRemoved,
    verifiedGone: Number(leftovers.rows[0].n) === 0 && filesRemoved === files.length,
  };
}

/** Delete the account and every byte of the user's data. */
export async function deleteAccount(ctx: AppContext, userId: string): Promise<{ filesRemoved: boolean }> {
  await ctx.db.query("DELETE FROM users WHERE id = $1", [userId]); // cascades to documents, chunks, conversations, turns
  const directory = path.join(ctx.config.uploadDir, userId);
  await fs.rm(directory, { recursive: true, force: true });
  return { filesRemoved: !(await exists(directory)) };
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

export async function documentStats(db: Db, userId: string) {
  const { rows } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'ready')::int AS ready,
            coalesce(sum(total_chunks) FILTER (WHERE status = 'ready'), 0)::int AS chunks,
            count(*) FILTER (WHERE status IN ('queued','processing'))::int AS processing
     FROM documents WHERE user_id = $1`,
    [userId],
  );
  return rows[0] as { ready: number; chunks: number; processing: number };
}
