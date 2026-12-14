/**
 * Vector helpers. Embeddings are stored in Postgres as raw Float32 bytes (bytea):
 * 384 numbers * 4 bytes = 1.5 KB per chunk, compact and fast to decode.
 *
 *                      dot(A, B)
 *   cosine(A, B) = -----------------
 *                   |A|  *  |B|
 *
 * It measures the angle between two vectors and ignores their length:
 * 1 = same direction, 0 = unrelated, -1 = opposite.
 * By hand: A=[3,4] B=[4,3] -> dot=24, |A|=|B|=5 -> 24/25 = 0.96.
 */

export function encodeVector(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

export function decodeVector(bytes: Buffer): Float32Array {
  // Copy into a fresh, correctly aligned buffer: a pooled Buffer may start at an odd offset.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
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
