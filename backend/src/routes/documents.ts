import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { badRequest, HttpError } from "../lib/errors.js";
import { requireAuth, requirePermission, uuidParam } from "../middleware/index.js";
import {
  createDocument,
  deleteDocuments,
  documentStats,
  getDocument,
  getStoredPath,
  listDocuments,
  restoreVersion,
  retryDocument,
} from "../services/documents.js";
import { detectFileKind } from "../services/extract/index.js";

export function documentRoutes(ctx: AppContext): Router {
  const router = Router();
  const { db, config } = ctx;
  router.use(requireAuth(ctx), requirePermission("documents:manage_own"));

  const incoming = path.join(config.uploadDir, "_incoming");
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, done) => {
        fs.mkdir(incoming, { recursive: true }).then(
          () => done(null, incoming),
          (error: Error) => done(error, incoming),
        );
      },
      filename: (_req, _file, done) => done(null, randomUUID()),
    }),
    limits: { fileSize: config.maxFileBytes, files: 1, fields: 5 },
    defParamCharset: "utf8", // keep non-ASCII filenames intact
  });

  router.get("/", async (req, res) => {
    const [documents, stats] = await Promise.all([listDocuments(db, req.userId), documentStats(db, req.userId)]);
    res.json({ documents, stats });
  });

  router.post("/", upload.single("file"), async (req, res) => {
    const file = req.file;
    if (!file) throw badRequest("Choose a file to upload.");
    try {
      const buffer = await fs.readFile(file.path);
      const kind = detectFileKind(buffer, file.originalname);
      // Decided from the file's bytes, not the browser-supplied type: a renamed .exe is not a PDF.
      if (!kind) throw new HttpError(415, "unsupported_type", "Unsupported file. Upload a PDF, Word (.docx), text (.txt) or Markdown (.md) file.");
      if (buffer.length === 0) throw badRequest("That file is empty.");

      const replacesId = typeof req.body?.replaces === "string" && req.body.replaces ? uuidParam(req.body.replaces) : undefined;
      const result = await createDocument(ctx, { userId: req.userId, originalName: file.originalname, kind, buffer, replacesId });
      res.status(202).json(result);
    } finally {
      await fs.rm(file.path, { force: true });
    }
  });

  router.get("/:id", async (req, res) => {
    res.json({ document: await getDocument(db, req.userId, uuidParam(req.params.id)) });
  });

  /** The original file, for "open at page N" from a citation. Only the owner can fetch it. */
  router.get("/:id/file", async (req, res) => {
    const stored = await getStoredPath(db, req.userId, uuidParam(req.params.id));
    const isPdf = stored.mime === "application/pdf";
    const download = req.query.download === "1" || !isPdf;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", stored.mime);
    res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(stored.filename)}`);
    res.sendFile(path.resolve(stored.path), (error) => {
      if (error && !res.headersSent) res.status(404).json({ error: { code: "file_missing", message: "The stored file is missing." } });
    });
  });

  router.post("/:id/retry", async (req, res) => {
    res.json({ document: await retryDocument(ctx, req.userId, uuidParam(req.params.id)) });
  });

  router.post("/:id/restore", async (req, res) => {
    res.status(202).json({ document: await restoreVersion(ctx, req.userId, uuidParam(req.params.id)) });
  });

  router.delete("/:id", async (req, res) => {
    const { allVersions } = z.object({ allVersions: z.enum(["true", "false"]).default("false") }).parse(req.query);
    const receipt = await deleteDocuments(ctx, req.userId, uuidParam(req.params.id), { allVersions: allVersions === "true" });
    res.json({ receipt });
  });

  return router;
}
