/**
 * Vector helpers. Embeddings live in Postgres in a pgvector `vector` column, and similarity is
 * computed inside the database with pgvector's cosine-distance operator `<=>` (see retrieval.ts).
 * These helpers only (de)serialise a Float32 vector to pgvector's text format
 *   [v0,v1,...,vN]
 * which is what we bind as a query parameter and cast with `$n::vector`.
 *
 * The cosine functions below are the hand-worked reference used by the unit tests and by
 * semantic.test.ts to check the embedding model; the live search no longer loops in JS.
 *
 *                      dot(A, B)
 *   cosine(A, B) = -----------------      (and  A <=> B  in SQL  =  1 - cosine(A, B))
 *                   |A|  *  |B|
 *
 * It measures the angle between two vectors and ignores their length:
 * 1 = same direction, 0 = unrelated, -1 = opposite.
 * By hand: A=[3,4] B=[4,3] -> dot=24, |A|=|B|=5 -> 24/25 = 0.96.
 */

/** Serialise a vector into pgvector's text input format, e.g. `[0.25,-1.5,3.125]`. */
export function toVectorLiteral(vector: Float32Array): string {
  return `[${vector.join(",")}]`;
}

/** Parse pgvector's text output (`[a,b,c]`) back into a Float32Array. */
export function parseVectorLiteral(text: string): Float32Array {
  const inner = text.slice(1, -1).trim();
  if (inner === "") return new Float32Array(0);
  return Float32Array.from(inner.split(","), Number);
}

export function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`Vectors must have the same length (${a.length} vs ${b.length})`);
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

export function norm(a: Float32Array): number {
  return Math.sqrt(dot(a, a));
}

/** Cosine similarity. A zero vector has no direction, so it scores 0 instead of dividing by zero. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const denominator = norm(a) * norm(b);
  if (denominator === 0) return 0;
  return Math.max(-1, Math.min(1, dot(a, b) / denominator));
}
