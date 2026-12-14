import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from "express";
import multer from "multer";
import { ZodError } from "zod";
import type { Config } from "../config.js";
import type { AppContext } from "../context.js";
import { forbidden, HttpError, notFound, unauthorized } from "../lib/errors.js";
import { readSession } from "../services/auth.js";
import { can, type Permission, type Role } from "../services/rbac.js";

export const SESSION_COOKIE = "receipts_session";

declare module "express-serve-static-core" {
  interface Request {
    /** Set by requireAuth. Every data query is scoped by this id. */
    userId: string;
    /** Set by requireAuth from the database (not from the token), so a role change applies at once. */
    role: Role;
  }
}

/**
 * Authentication: who is this? The token only proves the user id. Role and "disabled" are read from
 * the database on every request, so demoting or disabling an account takes effect immediately
 * (a signed token alone could not be revoked before it expires).
 */
export function requireAuth(ctx: AppContext): RequestHandler {
  return async (req, _res, next) => {
    const token = req.cookies?.[SESSION_COOKIE];
    const userId = typeof token === "string" ? readSession(token, ctx.sessionSecret) : null;
    if (!userId) return next(unauthorized());
    const { rows } = await ctx.db.query("SELECT role, disabled_at FROM users WHERE id = $1", [userId]);
    if (!rows[0]) return next(unauthorized()); // deleted account, lingering cookie
    if (rows[0].disabled_at) return next(forbidden("This account has been disabled. Contact an administrator.", "account_disabled"));
    req.userId = userId;
    req.role = rows[0].role as Role;
    next();
  };
}

/** Authorization: may this user do this? Use after requireAuth. */
export function requirePermission(permission: Permission): RequestHandler {
  return (req, _res, next) => (can(req.role, permission) ? next() : next(forbidden("You do not have permission to do that.")));
}

/**
 * CSRF defence, on top of SameSite cookies: a browser always sends `Origin` on cross-site POST /
 * PUT / DELETE, so any state-changing request from an origin we do not know is refused.
 * Requests without an Origin header (curl, server-to-server) carry no ambient browser cookies.
 */
export function originGuard(config: Config): RequestHandler {
  const allowed = new Set(config.corsOrigins);
  return (req, _res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (origin && !allowed.has(origin)) return next(new HttpError(403, "bad_origin", "Request origin is not allowed."));
    next();
  };
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A malformed id is "not found", never a database error. */
export function uuidParam(value: unknown): string {
  if (typeof value !== "string" || !uuidPattern.test(value)) throw notFound();
  return value;
}

export const errorHandler: ErrorRequestHandler = (error, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    const field = issue?.path.join(".");
    res.status(400).json({ error: { code: "invalid_input", message: field ? `${field}: ${issue?.message}` : (issue?.message ?? "Invalid input") } });
    return;
  }
  if (error instanceof multer.MulterError) {
    const tooBig = error.code === "LIMIT_FILE_SIZE";
    res.status(tooBig ? 413 : 400).json({
      error: { code: tooBig ? "file_too_large" : "upload_error", message: tooBig ? "That file is larger than the upload limit." : "The upload could not be processed." },
    });
    return;
  }
  if ((error as { type?: string }).type === "entity.parse.failed") {
    res.status(400).json({ error: { code: "invalid_json", message: "The request body is not valid JSON." } });
    return;
  }
  // Unknown failure: log it for the operator, tell the client nothing internal.
  console.error("[error]", error);
  res.status(500).json({ error: { code: "internal", message: "Something went wrong on our side." } });
};
