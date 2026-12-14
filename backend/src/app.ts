import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import type { AppContext } from "./context.js";
import { errorHandler, originGuard } from "./middleware/index.js";
import { notFound } from "./lib/errors.js";
import { adminRoutes } from "./routes/admin.js";
import { accountRoutes, authRoutes } from "./routes/auth.js";
import { chatRoutes } from "./routes/chat.js";
import { documentRoutes } from "./routes/documents.js";

export function createApp(ctx: AppContext) {
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet({ crossOriginResourcePolicy: { policy: "same-site" } }));
  app.use(cors({ origin: ctx.config.corsOrigins, credentials: true }));
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());
  app.use(originGuard(ctx.config));

  app.get("/api/health", async (_req, res) => {
    let database = true;
    try {
      await ctx.db.query("SELECT 1");
    } catch {
      database = false;
    }
    res.status(database ? 200 : 503).json({
      status: database ? "ok" : "degraded",
      database,
      embeddingModel: ctx.embedder.model,
      // Tells the UI whether answers are written by an LLM or in the key-free extractive mode.
      answerMode: ctx.generator.label.startsWith("extractive") ? "extractive" : "llm",
      generator: ctx.generator.label,
    });
  });

  app.use("/api/auth", authRoutes(ctx));
  app.use("/api/account", accountRoutes(ctx));
  app.use("/api/admin", adminRoutes(ctx));
  app.use("/api/documents", documentRoutes(ctx));
  app.use("/api", chatRoutes(ctx));

  app.use((_req, _res, next) => next(notFound("Route not found")));
  app.use(errorHandler);
  return app;
}
