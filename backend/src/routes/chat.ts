import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { requireAuth, requirePermission, uuidParam } from "../middleware/index.js";
import { ask, createConversation, deleteConversation, getConversation, listConversations, previewRetrieval } from "../services/chat.js";

const scope = z.array(z.string().uuid()).min(1).max(50).nullable().optional();

export function chatRoutes(ctx: AppContext): Router {
  const router = Router();
  const { db, config } = ctx;
  router.use(requireAuth(ctx), requirePermission("chat:use_own"));

  // Each question costs embedding CPU and (usually) a paid LLM call, so cap it per user.
  const askLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: config.nodeEnv === "test" ? 1000 : 20,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => req.userId,
    validate: { keyGeneratorIpFallback: false },
    message: { error: { code: "rate_limited", message: "You're asking too fast. Wait a moment and try again." } },
  });

  router.get("/conversations", async (req, res) => {
    res.json({ conversations: await listConversations(db, req.userId) });
  });

  router.post("/conversations", async (req, res) => {
    const { documentIds } = z.object({ documentIds: scope }).parse(req.body ?? {});
    res.status(201).json({ conversation: await createConversation(db, req.userId, documentIds ?? null) });
  });

  router.get("/conversations/:id", async (req, res) => {
    res.json(await getConversation(db, req.userId, uuidParam(req.params.id)));
  });

  router.delete("/conversations/:id", async (req, res) => {
    await deleteConversation(db, req.userId, uuidParam(req.params.id));
    res.status(204).end();
  });

  router.post("/conversations/:id/ask", askLimiter, async (req, res) => {
    const { question } = z.object({ question: z.string().trim().min(1, "Type a question first.").max(2000, "Keep questions under 2000 characters.") }).parse(req.body);
    res.json({ turn: await ask(ctx, req.userId, uuidParam(req.params.id), question) });
  });

  /** Retrieval only, no LLM: see what the search finds and why. */
  router.post("/retrieve", askLimiter, async (req, res) => {
    const body = z
      .object({ question: z.string().trim().min(1).max(2000), documentIds: scope, topK: z.number().int().min(1).max(20).optional() })
      .parse(req.body);
    res.json(await previewRetrieval(ctx, req.userId, body.question, body.documentIds ?? null, body.topK ?? config.topK));
  });

  return router;
}
