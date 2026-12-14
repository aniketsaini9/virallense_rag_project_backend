import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { Embedder } from "./services/embeddings.js";
import type { Generator } from "./services/llm.js";

/** Everything the services need. Passed in explicitly (not imported globally) so tests can swap parts. */
export interface AppContext {
  config: Config;
  db: Db;
  embedder: Embedder;
  generator: Generator;
  /** Signing key for session tokens. */
  sessionSecret: string;
  enqueueIngestion: (documentId: string) => void;
}
