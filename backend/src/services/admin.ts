import type { Db } from "../db.js";
import type { Role } from "./rbac.js";

/**
 * Account administration. Everything here works on ACCOUNT metadata and aggregate COUNTS.
 * There is deliberately no function in this file (or anywhere) that returns another user's
 * document names, text, passages or chats.
 */

export interface AdminUserRow {
  id: string;
  email: string;
  role: Role;
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  documents: number;
  chunks: number;
  storageBytes: number;
}

export async function listUsers(db: Db): Promise<AdminUserRow[]> {
  const { rows } = await db.query(
    `SELECT u.id, u.email, u.role, u.disabled_at, u.created_at, u.last_login_at,
            count(d.id) FILTER (WHERE d.status <> 'superseded')::int            AS documents,
            coalesce(sum(d.total_chunks) FILTER (WHERE d.status = 'ready'), 0)::int AS chunks,
            coalesce(sum(d.size_bytes), 0)::bigint                               AS storage_bytes
     FROM users u LEFT JOIN documents d ON d.user_id = u.id
     GROUP BY u.id
     ORDER BY u.created_at`,
  );
  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    role: row.role,
    disabled: row.disabled_at !== null,
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at ? row.last_login_at.toISOString() : null,
    documents: row.documents,
    chunks: row.chunks,
    storageBytes: Number(row.storage_bytes),
  }));
}

export async function systemStats(db: Db) {
  const { rows } = await db.query(
    `SELECT (SELECT count(*) FROM users)::int                                         AS users,
            (SELECT count(*) FROM users WHERE role = 'admin')::int                    AS admins,
            (SELECT count(*) FROM users WHERE disabled_at IS NOT NULL)::int           AS disabled,
            (SELECT count(*) FROM documents WHERE status = 'ready')::int              AS documents_ready,
            (SELECT count(*) FROM documents WHERE status IN ('queued','processing'))::int AS documents_processing,
            (SELECT count(*) FROM documents WHERE status = 'failed')::int             AS documents_failed,
            (SELECT count(*) FROM chunks)::int                                        AS chunks,
            (SELECT coalesce(sum(size_bytes), 0) FROM documents)::bigint              AS storage_bytes,
            (SELECT count(*) FROM chat_turns)::int                                    AS questions_asked`,
  );
  const row = rows[0];
  return {
    users: row.users as number,
    admins: row.admins as number,
    disabled: row.disabled as number,
    documentsReady: row.documents_ready as number,
    documentsProcessing: row.documents_processing as number,
    documentsFailed: row.documents_failed as number,
    chunks: row.chunks as number,
    storageBytes: Number(row.storage_bytes),
    questionsAsked: row.questions_asked as number,
  };
}

export async function countActiveAdmins(db: Db): Promise<number> {
  const { rows } = await db.query("SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND disabled_at IS NULL");
  return rows[0].n as number;
}

export interface AuditEntry {
  actorId: string | null;
  action: string;
  targetId?: string;
  detail?: Record<string, string | boolean | number | null>;
}

/** Ids and short codes only. Never put document names, text or e-mail addresses in `detail`. */
export async function writeAudit(db: Pick<Db, "query">, entry: AuditEntry): Promise<void> {
  await db.query("INSERT INTO audit_log (actor_id, action, target_id, detail) VALUES ($1, $2, $3, $4)", [
    entry.actorId,
    entry.action,
    entry.targetId ?? null,
    JSON.stringify(entry.detail ?? {}),
  ]);
}

export async function listAudit(db: Db, limit: number) {
  // Emails are looked up now, from the live users table: a deleted account shows as "deleted account".
  const { rows } = await db.query(
    `SELECT a.id, a.action, a.detail, a.created_at, a.actor_id, a.target_id,
            actor.email AS actor_email, target.email AS target_email
     FROM audit_log a
     LEFT JOIN users actor  ON actor.id  = a.actor_id
     LEFT JOIN users target ON target.id = a.target_id
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({
    id: String(row.id),
    action: row.action as string,
    detail: row.detail as Record<string, unknown>,
    createdAt: row.created_at.toISOString(),
    actor: row.actor_id ? (row.actor_email ?? "deleted account") : "system",
    target: row.target_id ? (row.target_email ?? "deleted account") : null,
  }));
}
