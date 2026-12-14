import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { conflict, forbidden, notFound } from "../lib/errors.js";
import { requireAuth, requirePermission, uuidParam } from "../middleware/index.js";
import { countActiveAdmins, listAudit, listUsers, systemStats, writeAudit } from "../services/admin.js";
import { deleteAccount } from "../services/documents.js";
import { ROLES } from "../services/rbac.js";

const update = z
  .object({ role: z.enum(ROLES).optional(), disabled: z.boolean().optional() })
  .refine((body) => body.role !== undefined || body.disabled !== undefined, "Nothing to change.");

/**
 * Account administration. Every route names the permission it needs. Note what is NOT here:
 * no route reads another user's documents, passages or chats.
 */
export function adminRoutes(ctx: AppContext): Router {
  const router = Router();
  const { db } = ctx;
  router.use(requireAuth(ctx));

  router.get("/stats", requirePermission("stats:read"), async (_req, res) => {
    res.json({ stats: await systemStats(db) });
  });

  router.get("/users", requirePermission("users:read"), async (_req, res) => {
    res.json({ users: await listUsers(db) });
  });

  router.patch("/users/:id", requirePermission("users:update"), async (req, res) => {
    const targetId = uuidParam(req.params.id);
    const changes = update.parse(req.body);
    // Not yourself: an admin cannot lock themselves out or demote themselves by accident. Because the
    // actor is always an active admin and is never the target, at least one active admin always remains.
    if (targetId === req.userId) throw forbidden("You can't change your own role or status. Ask another administrator.");

    const { rows } = await db.query("SELECT role, disabled_at FROM users WHERE id = $1", [targetId]);
    const target = rows[0];
    if (!target) throw notFound("No such user.");

    if (changes.role !== undefined && changes.role !== target.role) {
      await db.query("UPDATE users SET role = $2 WHERE id = $1", [targetId, changes.role]);
      await writeAudit(db, { actorId: req.userId, action: "user.role_changed", targetId, detail: { from: target.role, to: changes.role } });
    }
    const isDisabled = target.disabled_at !== null;
    if (changes.disabled !== undefined && changes.disabled !== isDisabled) {
      await db.query("UPDATE users SET disabled_at = CASE WHEN $2 THEN now() END WHERE id = $1", [targetId, changes.disabled]);
      await writeAudit(db, { actorId: req.userId, action: changes.disabled ? "user.disabled" : "user.enabled", targetId });
    }
    res.json({ user: (await listUsers(db)).find((user) => user.id === targetId) });
  });

  /** Deleting someone else's account. The admin must type the account's email, to prevent a mis-click. */
  router.delete("/users/:id", requirePermission("users:delete"), async (req, res) => {
    const targetId = uuidParam(req.params.id);
    const { confirmEmail } = z.object({ confirmEmail: z.string().min(1) }).parse(req.body);
    if (targetId === req.userId) throw forbidden("Delete your own account from the Account page.");

    const { rows } = await db.query("SELECT email, role, disabled_at FROM users WHERE id = $1", [targetId]);
    const target = rows[0];
    if (!target) throw notFound("No such user.");
    if (confirmEmail.trim().toLowerCase() !== String(target.email).toLowerCase()) throw conflict("The email you typed does not match this account.", "confirm_mismatch");
    if (target.role === "admin" && target.disabled_at === null && (await countActiveAdmins(db)) <= 1) {
      throw conflict("That is the only administrator.", "last_admin");
    }

    const result = await deleteAccount(ctx, targetId);
    await writeAudit(db, { actorId: req.userId, action: "user.deleted", targetId, detail: { filesRemoved: result.filesRemoved } });
    res.json({ deleted: true, ...result });
  });

  router.get("/audit", requirePermission("audit:read"), async (req, res) => {
    const limit = z.coerce.number().int().min(1).max(200).catch(50).parse(req.query.limit);
    res.json({ entries: await listAudit(db, limit) });
  });

  return router;
}
