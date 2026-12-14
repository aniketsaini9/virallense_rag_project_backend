import path from "node:path";
import { z } from "zod";

/**
 * All configuration comes from environment variables and is validated once at
 * startup, so a typo fails loudly at boot instead of at the first request.
 */
const bool = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value && value.trim() !== "" ? value.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  CORS_ORIGINS: z.string().default("http://localhost:3000,http://127.0.0.1:3000"),

  // Sessions
  JWT_SECRET: optionalString,
  COOKIE_SECURE: bool,
  COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).default("lax"),
  SESSION_DAYS: z.coerce.number().int().positive().default(7),
  // Comma-separated e-mails that become admins when they sign up (or at boot, if already registered).
  ADMIN_EMAILS: z.string().default(""),

  // Uploads
  UPLOAD_DIR: z.string().default("./uploads"),
  MAX_FILE_SIZE_MB: z.coerce.number().positive().default(50),
  MAX_PAGES: z.coerce.number().int().positive().default(800),
  MAX_DOCUMENTS_PER_USER: z.coerce.number().int().positive().default(200),

  // RAG pipeline
  EMBEDDING_MODEL: z.string().default("Xenova/all-MiniLM-L6-v2"),
  MODEL_CACHE_DIR: z.string().default("./.model-cache"),
  CHUNK_TARGET_CHARS: z.coerce.number().int().min(200).default(800),
  CHUNK_OVERLAP_CHARS: z.coerce.number().int().min(0).default(120),
  TOP_K: z.coerce.number().int().min(1).max(20).default(6),
  // Below this cosine similarity (and with no keyword hit) we do not even call the LLM.
  MIN_COSINE: z.coerce.number().min(0).max(1).default(0.2),

  // LLM
  LLM_PROVIDER: z
    .enum(["auto", "anthropic", "openai", "gemini", "groq", "extractive"])
    .default("auto"),
  ANTHROPIC_API_KEY: optionalString,
  OPENAI_API_KEY: optionalString,
  GEMINI_API_KEY: optionalString,
  GROQ_API_KEY: optionalString,
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5-5"),
  OPENAI_MODEL: z.string().default("gpt-6-luna"),
  GEMINI_MODEL: z.string().default("gemini-3.8-flash"),
  GROQ_MODEL: z.string().default("openai/gpt-oss-20b"),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
});

export type Config = ReturnType<typeof parseConfig>;

export function parseConfig(env: NodeJS.ProcessEnv) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const raw = parsed.data;

  const keyByProvider = {
    anthropic: raw.ANTHROPIC_API_KEY,
    openai: raw.OPENAI_API_KEY,
    gemini: raw.GEMINI_API_KEY,
    groq: raw.GROQ_API_KEY,
  } as const;

  // "auto" picks the first provider that has a key, otherwise the key-free extractive mode.
  let provider: "anthropic" | "openai" | "gemini" | "groq" | "extractive";
  if (raw.LLM_PROVIDER === "auto") {
    const found = (Object.keys(keyByProvider) as (keyof typeof keyByProvider)[]).find(
      (name) => keyByProvider[name],
    );
    provider = found ?? "extractive";
  } else {
    provider = raw.LLM_PROVIDER;
    if (provider !== "extractive" && !keyByProvider[provider]) {
      throw new Error(
        `Invalid configuration:\n  - LLM_PROVIDER=${provider} but its API key is not set. ` +
          `Set the key, or use LLM_PROVIDER=auto / extractive.`,
      );
    }
  }

  if (raw.COOKIE_SAMESITE === "none" && !raw.COOKIE_SECURE) {
    throw new Error("Invalid configuration:\n  - COOKIE_SAMESITE=none requires COOKIE_SECURE=true");
  }
  if (raw.CHUNK_OVERLAP_CHARS >= raw.CHUNK_TARGET_CHARS / 2) {
    throw new Error("Invalid configuration:\n  - CHUNK_OVERLAP_CHARS must be below half of CHUNK_TARGET_CHARS");
  }

  return {
    nodeEnv: raw.NODE_ENV,
    port: raw.PORT,
    databaseUrl: raw.DATABASE_URL,
    corsOrigins: raw.CORS_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean),
    jwtSecret: raw.JWT_SECRET,
    cookieSecure: raw.COOKIE_SECURE,
    cookieSameSite: raw.COOKIE_SAMESITE,
    sessionDays: raw.SESSION_DAYS,
    adminEmails: new Set(raw.ADMIN_EMAILS.split(",").map((email) => email.trim().toLowerCase()).filter(Boolean)),
    uploadDir: path.resolve(raw.UPLOAD_DIR),
    maxFileBytes: Math.round(raw.MAX_FILE_SIZE_MB * 1024 * 1024),
    maxPages: raw.MAX_PAGES,
    maxDocumentsPerUser: raw.MAX_DOCUMENTS_PER_USER,
    embeddingModel: raw.EMBEDDING_MODEL,
    modelCacheDir: path.resolve(raw.MODEL_CACHE_DIR),
    chunkTargetChars: raw.CHUNK_TARGET_CHARS,
    chunkOverlapChars: raw.CHUNK_OVERLAP_CHARS,
    topK: raw.TOP_K,
    minCosine: raw.MIN_COSINE,
    llm: {
      provider,
      timeoutMs: raw.LLM_TIMEOUT_MS,
      keys: keyByProvider,
      models: {
        anthropic: raw.ANTHROPIC_MODEL,
        openai: raw.OPENAI_MODEL,
        gemini: raw.GEMINI_MODEL,
        groq: raw.GROQ_MODEL,
      },
    },
  };
}
