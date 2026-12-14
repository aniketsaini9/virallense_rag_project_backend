import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import pg from "pg";
import request from "supertest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { AppContext } from "../src/context.js";
import { createPool, migrate } from "../src/db.js";
import type { Embedder } from "../src/services/embeddings.js";
import { IngestionQueue } from "../src/services/ingestion.js";
import { createExtractiveGenerator, type Generator, type ModelAnswer } from "../src/services/llm.js";

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? "postgresql://receipts:receipts_local_password@127.0.0.1:5440/postgres";
const TEST_DB = "receipts_test";
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? `postgresql://receipts:receipts_local_password@127.0.0.1:5440/${TEST_DB}`;

/** True when a Postgres server is reachable; integration tests are skipped (loudly) otherwise. */
export async function databaseAvailable(): Promise<boolean> {
  const admin = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 2000 });
  try {
    await admin.connect();
    await admin.end();
    return true;
  } catch {
    console.warn("\n[tests] Postgres is not reachable: skipping integration tests. Run `docker compose up -d postgres`.\n");
    return false;
  }
}

async function recreateTestDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
}

/**
 * Deterministic stand-in for the real embedding model: hashed bag-of-words, L2-normalised.
 * Texts sharing words get similar vectors, which is enough to test the pipeline quickly.
 * (semantic.test.ts uses the real model.)
 */
export const FAKE_DIMENSIONS = 4096; // wide enough that unrelated words rarely share a bucket
export const fakeEmbedder: Embedder = {
  model: "test/hashed-bag-of-words",
  async embed(texts) {
    return texts.map((text) => {
      const vector = new Float32Array(FAKE_DIMENSIONS);
      for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
        vector[createHash("md5").update(word).digest().readUInt16BE(0) % FAKE_DIMENSIONS]! += 1;
      }
      const length = Math.hypot(...vector) || 1;
      return vector.map((v) => v / length);
    });
  },
};

export const scripted = (answer: ModelAnswer | (() => ModelAnswer)): Generator & { calls: number } => {
  const generator = {
    label: "scripted test model",
    calls: 0,
    async generate() {
      generator.calls++;
      return typeof answer === "function" ? answer() : answer;
    },
  };
  return generator;
};

export interface TestEnv {
  ctx: AppContext;
  app: ReturnType<typeof createApp>;
  queue: IngestionQueue;
  uploadDir: string;
  close(): Promise<void>;
  /** A fresh browser-like client that keeps its session cookie. */
  client(): ReturnType<typeof request.agent>;
  signUp(email?: string): Promise<{ agent: ReturnType<typeof request.agent>; userId: string; email: string }>;
  upload(agent: ReturnType<typeof request.agent>, filename: string, buffer: Buffer, extra?: Record<string, string>): Promise<request.Response>;
}

let counter = 0;

export async function createTestEnv(
  options: { embedder?: Embedder; generator?: Generator; fresh?: boolean; env?: Record<string, string> } = {},
): Promise<TestEnv> {
  if (options.fresh !== false) await recreateTestDatabase();
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), "receipts-test-"));
  const config = parseConfig({
    NODE_ENV: "test",
    DATABASE_URL: TEST_DATABASE_URL,
    UPLOAD_DIR: uploadDir,
    LLM_PROVIDER: "extractive",
    MIN_COSINE: "0.15",
    JWT_SECRET: "test-secret-test-secret-test-secret-123456",
    ...options.env,
  });
  const db = createPool(config.databaseUrl);
  await migrate(db);

  const queue = new IngestionQueue(() => ctx);
  const ctx: AppContext = {
    config,
    db,
    embedder: options.embedder ?? fakeEmbedder,
    generator: options.generator ?? createExtractiveGenerator(),
    sessionSecret: config.jwtSecret!,
    enqueueIngestion: (id) => queue.enqueue(id),
  };
  const app = createApp(ctx);

  const client = () => request.agent(app);
  return {
    ctx,
    app,
    queue,
    uploadDir,
    client,
    async close() {
      await queue.idle();
      await db.end();
      await fs.rm(uploadDir, { recursive: true, force: true });
    },
    async signUp(email = `user${++counter}-${Date.now()}@example.com`) {
      const agent = client();
      const response = await agent.post("/api/auth/signup").send({ email, password: "correct horse battery" });
      if (response.status !== 201) throw new Error(`signup failed: ${response.status} ${JSON.stringify(response.body)}`);
      return { agent, userId: response.body.user.id as string, email };
    },
    async upload(agent, filename, buffer, extra = {}) {
      let req = agent.post("/api/documents").attach("file", buffer, { filename, contentType: "application/pdf" });
      for (const [key, value] of Object.entries(extra)) req = req.field(key, value);
      const response = await req;
      await queue.idle();
      return response;
    },
  };
}
