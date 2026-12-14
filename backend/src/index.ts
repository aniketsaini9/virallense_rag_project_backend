import fs from "node:fs";
import { createApp } from "./app.js";
import { parseConfig } from "./config.js";
import type { AppContext } from "./context.js";
import { createPool, migrate } from "./db.js";
import { promoteConfiguredAdmins } from "./services/auth.js";
import { loadSessionSecret } from "./services/auth.js";
import { createLocalEmbedder } from "./services/embeddings.js";
import { IngestionQueue } from "./services/ingestion.js";
import { createLlmGenerator } from "./services/llm.js";

// Load .env from the project root (when running outside Docker). Real environment variables win.
for (const candidate of ["../.env", ".env"]) {
  if (fs.existsSync(candidate)) {
    try {
      process.loadEnvFile(candidate);
    } catch {
      /* unreadable .env: fall through to the validation error below */
    }
  }
}

const config = parseConfig(process.env);
const db = createPool(config.databaseUrl);

const applied = await migrate(db);
if (applied.length > 0) console.log(`[db] applied migrations: ${applied.join(", ")}`);
const promoted = await promoteConfiguredAdmins(db, config.adminEmails);
if (promoted > 0) console.log(`[auth] promoted ${promoted} configured admin account(s)`);

const embedder = createLocalEmbedder(config.embeddingModel, config.modelCacheDir);
const generator = createLlmGenerator(config);
const queue = new IngestionQueue(() => ctx);
const ctx: AppContext = {
  config,
  db,
  embedder,
  generator,
  sessionSecret: await loadSessionSecret(db, config),
  enqueueIngestion: (id) => queue.enqueue(id),
};

fs.mkdirSync(config.uploadDir, { recursive: true });

// Load the embedding model in the background so the first upload or question is not slow.
void embedder.embed(["warm up"]).then(
  () => console.log(`[model] ${embedder.model} ready`),
  (error) => console.error("[model] could not load the embedding model:", error),
);

const recovered = await queue.recover();
if (recovered > 0) console.log(`[ingest] resumed ${recovered} unfinished document(s)`);

const server = createApp(ctx).listen(config.port, () => {
  console.log(`[api] listening on :${config.port}`);
  console.log(`[llm] answers via: ${generator.label}`);
});

const shutdown = () => {
  server.close(() => void db.end().then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
