import { Router, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { conflict, forbidden, unauthorized } from "../lib/errors.js";
import { requireAuth, SESSION_COOKIE } from "../middleware/index.js";
import { getUser, logIn, signSession, signUp, verifyPassword, type PublicUser } from "../services/auth.js";
import { countActiveAdmins, writeAudit } from "../services/admin.js";
import { deleteAccount } from "../services/documents.js";

const credentials = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address.").max(254),
  password: z.string().min(8, "Use at least 8 characters.").max(128, "Use at most 128 characters."),
});

export function authRoutes(ctx: AppContext): Router {
  const router = Router();
  const { config, db } = ctx;
  const authenticated = requireAuth(ctx);

  // Slows down password guessing. Keyed by IP + email so one noisy client cannot lock out others.
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: config.nodeEnv === "test" ? 1000 : 30,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => `${req.ip}:${String(req.body?.email ?? "").toLowerCase()}`,
    validate: { keyGeneratorIpFallback: false },
    message: { error: { code: "rate_limited", message: "Too many attempts. Try again in a few minutes." } },
  });

  const startSession = (res: Response, user: PublicUser) => {
    res.cookie(SESSION_COOKIE, signSession(user.id, ctx.sessionSecret, config.sessionDays), {
      httpOnly: true, // not readable by page scripts, which limits what an XSS bug could steal
      secure: config.cookieSecure,
      sameSite: config.cookieSameSite,
      maxAge: config.sessionDays * 24 * 60 * 60 * 1000,
      path: "/",
    });
  };

  router.post("/signup", limiter, async (req, res) => {
    const { email, password } = credentials.parse(req.body);
    // Operator-configured addresses become admins; everyone else is a member. Nobody can pick a role.
    const bootstrapAdmin = config.adminEmails.has(email);
    const user = await signUp(db, email, password, bootstrapAdmin ? "admin" : "member");
    if (bootstrapAdmin) await writeAudit(db, { actorId: null, action: "role.bootstrap_admin", targetId: user.id });
    startSession(res, user);
    res.status(201).json({ user });
  });

  router.post("/login", limiter, async (req, res) => {
    const { email, password } = credentials.parse(req.body);
    const user = await logIn(db, email, password);
    startSession(res, user);
    res.json({ user });
  });

  router.post("/logout", (_req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: "/", httpOnly: true, secure: config.cookieSecure, sameSite: config.cookieSameSite });
    res.status(204).end();
  });

  router.get("/me", authenticated, async (req, res) => {
    const user = await getUser(db, req.userId);
    if (!user) throw unauthorized(); // account was deleted but the cookie lingers
    res.json({ user });
  });

  return router;
}

export function accountRoutes(ctx: AppContext): Router {
  const router = Router();
  router.use(requireAuth(ctx));

  /** Permanently deletes the account and everything in it. Requires the password. */
  router.delete("/", async (req, res) => {
    const { password } = z.object({ password: z.string().min(1) }).parse(req.body);
    if (!(await verifyPassword(ctx.db, req.userId, password))) throw forbidden("Incorrect password.");
    const lastAdmin = req.role === "admin" && (await countActiveAdmins(ctx.db)) <= 1;
    if (lastAdmin) throw conflict("You are the only administrator. Make someone else an admin before deleting this account.", "last_admin");
    const result = await deleteAccount(ctx, req.userId);
    await writeAudit(ctx.db, { actorId: req.userId, action: "account.deleted_by_owner", targetId: req.userId });
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ deleted: true, ...result });
  });

  return router;
}
