import type { AppContext } from "../context.js";
import { truncate } from "../lib/text.js";
import { toVectorLiteral } from "./vector.js";
import type { SourcePassage } from "./verify.js";

/**
 * Retrieval: from "everything the user uploaded" to the handful of passages worth reading.
 *
 *   1. VECTOR search   embed the question, compare with every chunk by cosine similarity.
 *                      Finds passages with the same MEANING even when the words differ.
 *   2. KEYWORD search  Postgres full-text search. Finds exact terms: part numbers, names,
 *                      "clause 5.2", "$750": things embeddings are weak at, and common in tables.
 *   3. FUSION          Reciprocal Rank Fusion merges the two ranked lists: a passage found by
 *                      both rises to the top, and no score scaling is needed.
 *
 * Privacy: every query is scoped by `user_id` here, in SQL, before any ranking happens.
 * Only documents with status 'ready' are searched, so superseded versions can never appear.
 *
 * pgvector computes cosine distance (`<=>`) over all of a user's in-scope chunks inside Postgres,
 * exactly (no approximate index), which is fast for personal libraries. The `vector` column is
 * dimension-agnostic, so the same path serves the 384-dim production model and the 4096-dim test
 * embedder; see docs/DECISIONS.md for why there is no ANN index yet and when to add one.
 */

export interface Candidate {
  chunkId: string;
  documentId: string;
  documentName: string;
  version: number;
  pageStart: number;
  pageEnd: number;
  kind: "text" | "table";
  flagged: boolean;
  cosine: number | null;
  vectorRank: number | null;
  keywordRank: number | null;
  fusedScore: number;
  selected: boolean;
}

export interface RetrievalTrace {
  question: string;
  searchedQuery: string;
  embeddingModel: string;
  dimensions: number | null;
  documentsSearched: number;
  chunksSearched: number;
  keywordHits: number;
  /** The most distinct query terms any single chunk contained. */
  keywordBestMatched: number;
  topK: number;
  minCosine: number;
  bestCosine: number | null;
  gate: "passed" | "no_documents" | "no_relevant_passages";
  timingsMs: { embed: number; vector: number; keyword: number };
  candidates: (Omit<Candidate, "selected"> & { selected: boolean })[];
}

export interface RetrievalResult {
  sources: SourcePassage[];
  closest: SourcePassage[];
  trace: RetrievalTrace;
}

const RRF_K = 60;
const POOL = 30; // how many results each search contributes to the fusion
const TRACE_CANDIDATES = 10;

/**
 * Query terms for Postgres full-text search: letters/digits only (so nothing can be injected into
 * tsquery syntax), split on hyphens exactly like the index is ("AC-1038" -> "ac", "1038").
 */
export function queryTerms(text: string): string[] {
  const terms = new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((term) => term.length >= 2));
  return [...terms].slice(0, 16);
}

export async function retrieve(
  ctx: AppContext,
  input: { userId: string; question: string; searchQuery?: string; documentIds: string[] | null; topK?: number },
): Promise<RetrievalResult> {
  const { db, embedder, config } = ctx;
  const topK = input.topK ?? config.topK;
  const searchedQuery = input.searchQuery ?? input.question;

  // $1 user, $2 embedding model, $3 optional document filter. Same scope clause for both searches.
  const scope = `c.user_id = $1 AND d.user_id = $1 AND d.status = 'ready' AND d.embedding_model = $2 AND ($3::uuid[] IS NULL OR d.id = ANY($3::uuid[]))`;
  const scopeParams = [input.userId, embedder.model, input.documentIds];

  const counts = await db.query(
    `SELECT count(DISTINCT d.id)::int AS documents, count(c.id)::int AS chunks FROM chunks c JOIN documents d ON d.id = c.document_id WHERE ${scope}`,
    scopeParams,
  );
  const { documents, chunks } = counts.rows[0] as { documents: number; chunks: number };

  const trace: RetrievalTrace = {
    question: input.question,
    searchedQuery,
    embeddingModel: embedder.model,
    dimensions: null,
    documentsSearched: documents,
    chunksSearched: chunks,
    keywordHits: 0,
    keywordBestMatched: 0,
    topK,
    minCosine: config.minCosine,
    bestCosine: null,
    gate: "passed",
    timingsMs: { embed: 0, vector: 0, keyword: 0 },
    candidates: [],
  };
  if (chunks === 0) {
    trace.gate = "no_documents";
    return { sources: [], closest: [], trace };
  }

  // 1. Vector search — pgvector ranks every in-scope chunk by cosine distance (`<=>`) in the
  //    database and returns only the closest POOL. `1 - distance` is the cosine similarity.
  let t = performance.now();
  const [queryVector] = await embedder.embed([searchedQuery]);
  trace.timingsMs.embed = performance.now() - t;
  trace.dimensions = queryVector!.length;
  const qvec = toVectorLiteral(queryVector!);
  // A question with no direction (a zero vector) matches nothing: skip it rather than ask pgvector
  // to divide by zero (its cosine distance to a zero vector is NaN).
  const queryHasDirection = queryVector!.some((value) => value !== 0);

  t = performance.now();
  const cosines = new Map<string, number>();
  const vectorRanking: [string, number][] = [];
  if (queryHasDirection) {
    const stored = await db.query(
      `SELECT c.id, 1 - (c.embedding <=> $4::vector) AS cosine
         FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE ${scope}
        ORDER BY c.embedding <=> $4::vector
        LIMIT ${POOL}`,
      [...scopeParams, qvec],
    );
    for (const row of stored.rows) {
      const cosine = Number(row.cosine);
      cosines.set(row.id, cosine);
      vectorRanking.push([row.id, cosine]);
    }
  }
  trace.timingsMs.vector = performance.now() - t;
  trace.bestCosine = vectorRanking[0]?.[1] ?? null;

  // 2. Keyword search
  t = performance.now();
  // Postgres' ts_rank has no IDF: a term that appears in every table row ("ac") would outweigh a
  // rare, decisive one ("1038"). So rank first by HOW MANY DISTINCT query terms a chunk contains,
  // and only then by ts_rank_cd. That is what makes an exact part number or clause number win.
  const terms = queryTerms(searchedQuery);
  const keywordRows =
    terms.length > 0
      ? (
          await db.query(
            `SELECT id, matched, rank FROM (
               SELECT c.id,
                      (${terms.map((_, i) => `(c.tsv @@ to_tsquery('english', $${4 + i}))::int`).join(" + ")}) AS matched,
                      ts_rank_cd(c.tsv, to_tsquery('english', $${4 + terms.length})) AS rank
               FROM chunks c JOIN documents d ON d.id = c.document_id
               WHERE ${scope} AND c.tsv @@ to_tsquery('english', $${4 + terms.length})
             ) hits ORDER BY matched DESC, rank DESC LIMIT ${POOL}`,
            [...scopeParams, ...terms, terms.join(" | ")],
          )
        ).rows
      : [];
  trace.timingsMs.keyword = performance.now() - t;
  trace.keywordHits = keywordRows.length;
  trace.keywordBestMatched = keywordRows.length > 0 ? Number(keywordRows[0].matched) : 0;
  // One shared common word ("give" in "give me a recipe" vs "giving notice") is not evidence of
  // relevance. A keyword match only counts when 2+ distinct terms match (or the question has just 1-2 terms).
  const lexicallyRelevant = trace.keywordBestMatched >= 2 || (terms.length <= 2 && trace.keywordBestMatched >= 1);

  // Candidates found only by keyword search still need a cosine for the tie-break below and the
  // trace. Score the ones the vector search did not already rank, with the same `<=>` operator.
  if (queryHasDirection) {
    const missing = [...new Set(keywordRows.map((row) => row.id as string))].filter((id) => !cosines.has(id));
    if (missing.length > 0) {
      const extra = await db.query(
        `SELECT id, 1 - (embedding <=> $2::vector) AS cosine FROM chunks WHERE id = ANY($1::uuid[]) AND user_id = $3`,
        [missing, qvec, input.userId],
      );
      for (const row of extra.rows) cosines.set(row.id, Number(row.cosine));
    }
  }

  // 3. Reciprocal Rank Fusion:  score = sum over lists of 1 / (60 + rank)
  const fused = new Map<string, { score: number; vectorRank: number | null; keywordRank: number | null }>();
  const entry = (id: string) => fused.get(id) ?? { score: 0, vectorRank: null, keywordRank: null };
  vectorRanking.forEach(([id], index) => {
    const e = entry(id);
    e.vectorRank = index + 1;
    e.score += 1 / (RRF_K + index + 1);
    fused.set(id, e);
  });
  keywordRows.forEach((row, index) => {
    const e = entry(row.id);
    e.keywordRank = index + 1;
    e.score += 1 / (RRF_K + index + 1);
    fused.set(row.id, e);
  });

  const ranked = [...fused].sort((a, b) => b[1].score - a[1].score || (cosines.get(b[0]) ?? 0) - (cosines.get(a[0]) ?? 0));
  const top = ranked.slice(0, Math.max(topK, TRACE_CANDIDATES));
  if (top.length === 0 || (trace.bestCosine! < config.minCosine && !lexicallyRelevant)) {
    trace.gate = "no_relevant_passages";
  }

  const rows = (
    await db.query(
      `SELECT c.id, c.document_id, c.page_start, c.page_end, c.kind, c.content, c.page_spans, c.flagged, d.filename, d.version
       FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.id = ANY($1::uuid[]) AND c.user_id = $2`,
      [top.map(([chunkId]) => chunkId), input.userId],
    )
  ).rows;
  const byId = new Map(rows.map((row) => [row.id as string, row]));

  const selectedIds = new Set(top.slice(0, topK).map(([chunkId]) => chunkId));
  const closest: SourcePassage[] = [];
  top.forEach(([chunkId, info]) => {
    const row = byId.get(chunkId);
    if (!row) return;
    const selected = selectedIds.has(chunkId);
    trace.candidates.push({
      chunkId,
      documentId: row.document_id,
      documentName: row.filename,
      version: row.version,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      kind: row.kind,
      flagged: row.flagged,
      cosine: cosines.get(chunkId) ?? null,
      vectorRank: info.vectorRank,
      keywordRank: info.keywordRank,
      fusedScore: info.score,
      selected,
    });
    if (selected) {
      closest.push({
        id: closest.length + 1,
        chunkId,
        documentId: row.document_id,
        documentName: row.filename,
        version: row.version,
        pageStart: row.page_start,
        pageEnd: row.page_end,
        content: row.content,
        flagged: row.flagged,
        pageSpans: row.page_spans,
      });
    }
  });
  trace.candidates = trace.candidates.slice(0, Math.max(topK, TRACE_CANDIDATES));
  // `sources` is what the LLM may read. When the gate refuses it is empty, but `closest` still
  // lets the UI show the user what was nearest, clearly labelled as "not an answer".
  return { sources: trace.gate === "passed" ? closest : [], closest, trace };
}

export const snippet = (text: string) => truncate(text.replace(/\s+/g, " "), 240);
