import { env, pipeline } from "@huggingface/transformers";

/**
 * Embeddings turn text into a vector of numbers so that texts with similar MEANING end up with
 * similar vectors (small angle between them), even when they share no words:
 *   "how much do I get for my desk?"  ~  "home office stipend of $750".
 *
 * The model runs locally inside the backend (ONNX, CPU). Consequences worth knowing:
 *   + document text never leaves the server just to be indexed (privacy), and there is no API key;
 *   + the same model MUST embed both the chunks and the questions, so the model name is stored
 *     with every document and retrieval only compares vectors made by the current model.
 *   - all-MiniLM-L6-v2 reads at most ~256 tokens, so chunks stay short (see chunking.ts).
 */
export interface Embedder {
  readonly model: string;
  embed(texts: string[]): Promise<Float32Array[]>;
}

export function createLocalEmbedder(model: string, cacheDir: string): Embedder {
  env.cacheDir = cacheDir;
  let extractor: Promise<Awaited<ReturnType<typeof loadExtractor>>> | undefined;

  const loadExtractor = () => pipeline("feature-extraction", model, { dtype: "q8" });

  return {
    model,
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      extractor ??= loadExtractor();
      const run = await extractor;
      const output = await run(texts, { pooling: "mean", normalize: true });
      const dimensions = output.dims[1]!;
      const data = output.data as Float32Array;
      // Copy each row: slices of one big buffer would keep the whole batch alive.
      return texts.map((_, row) => Float32Array.from(data.subarray(row * dimensions, (row + 1) * dimensions)));
    },
  };
}

/** Embed in small batches so progress can be reported and memory stays flat on long documents. */
export async function embedInBatches(
  embedder: Embedder,
  texts: string[],
  onProgress?: (done: number, total: number) => void,
  batchSize = 16,
): Promise<Float32Array[]> {
  const vectors: Float32Array[] = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    vectors.push(...(await embedder.embed(texts.slice(start, start + batchSize))));
    onProgress?.(Math.min(start + batchSize, texts.length), texts.length);
  }
  return vectors;
}
