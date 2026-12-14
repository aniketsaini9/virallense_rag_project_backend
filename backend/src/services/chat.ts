import type { AppContext } from "../context.js";
import type { Db } from "../db.js";
import { badRequest, notFound } from "../lib/errors.js";
import { truncate } from "../lib/text.js";
import { NOT_FOUND_MESSAGE } from "./llm.js";
import { retrieve, type RetrievalTrace } from "./retrieval.js";
import { pageAt } from "./chunking.js";
import { quarantine } from "./safety.js";
import { cleanCitationMarkers, findUngroundedFigures, rangesIn, verifyCitations, type SourcePassage, type VerifiedCitation } from "./verify.js";

export interface Warning {
  code: "ungrounded_figures" | "dropped_citations" | "flagged_source" | "extractive_mode";
  message: string;
}

export interface TurnTrace extends RetrievalTrace {
  /** The passages that were retrieved (full text), whether or not the answer used them. */
  retrieved: SourcePassage[];
  verification: { quotesProposed: number; quotesVerified: number; quotesRejected: number };
  llmMs: number | null;
}

export interface TurnDto {
  id: string;
  conversationId: string;
  question: string;
  answer: string;
  /** answered = verified citations; refused = nothing relevant / model said no; unverified = could not verify, so no answer. */
  outcome: "answered" | "refused" | "unverified";
  provider: string;
  citations: VerifiedCitation[];
  warnings: Warning[];
  trace: TurnTrace;
  createdAt: string;
}

export interface ConversationDto {
  id: string;
  title: string;
  /** null = all of the user's documents */
  scope: string[] | null;
  createdAt: string;
  updatedAt: string;
}

const toConversation = (row: any): ConversationDto => ({
  id: row.id,
  title: row.title,
  scope: row.scope,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

const toTurn = (row: any): TurnDto => ({
  id: row.id,
  conversationId: row.conversation_id,
  question: row.question,
  answer: row.answer,
  outcome: row.outcome,
  provider: row.provider,
  citations: row.citations,
  warnings: row.warnings,
  trace: row.trace,
  createdAt: row.created_at.toISOString(),
});

export async function createConversation(db: Db, userId: string, documentIds: string[] | null): Promise<ConversationDto> {
  if (documentIds) {
    const unique = [...new Set(documentIds)];
    if (unique.length === 0) throw badRequest("Pick at least one document, or search all of them.");
    const owned = await db.query("SELECT count(*)::int AS n FROM documents WHERE user_id = $1 AND id = ANY($2::uuid[])", [userId, unique]);
    if (owned.rows[0].n !== unique.length) throw notFound("One of the selected documents was not found");
    documentIds = unique;
  }
  const { rows } = await db.query("INSERT INTO conversations (user_id, scope) VALUES ($1, $2) RETURNING *", [userId, documentIds]);
  return toConversation(rows[0]);
}

export async function listConversations(db: Db, userId: string): Promise<ConversationDto[]> {
  const { rows } = await db.query("SELECT * FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100", [userId]);
  return rows.map(toConversation);
}

export async function getConversation(db: Db, userId: string, conversationId: string): Promise<{ conversation: ConversationDto; turns: TurnDto[] }> {
  const found = await db.query("SELECT * FROM conversations WHERE id = $1 AND user_id = $2", [conversationId, userId]);
  if (!found.rows[0]) throw notFound("Conversation not found");
  const turns = await db.query("SELECT * FROM chat_turns WHERE conversation_id = $1 AND user_id = $2 ORDER BY created_at", [conversationId, userId]);
  return { conversation: toConversation(found.rows[0]), turns: turns.rows.map(toTurn) };
}

export async function deleteConversation(db: Db, userId: string, conversationId: string): Promise<void> {
  const result = await db.query("DELETE FROM conversations WHERE id = $1 AND user_id = $2", [conversationId, userId]);
  if (result.rowCount === 0) throw notFound("Conversation not found");
}

/** A short follow-up like "and for Europe?" is searched together with the previous question. */
function buildSearchQuery(question: string, previousQuestion: string | undefined): string {
  const words = question.trim().split(/\s+/).length;
  return previousQuestion && words < 6 ? `${previousQuestion} ${question}` : question;
}

export async function ask(ctx: AppContext, userId: string, conversationId: string, rawQuestion: string): Promise<TurnDto> {
  const { db, generator } = ctx;
  const question = rawQuestion.trim();
  if (!question) throw badRequest("Type a question first.");

  const { conversation, turns } = await getConversation(db, userId, conversationId);
  const answeredTurns = turns.filter((turn) => turn.outcome === "answered");
  const history = answeredTurns.slice(-3).map((turn) => ({ question: turn.question, answer: turn.answer }));

  // 1-3. Retrieve. Scoped to this user in SQL; only live (ready) versions are searched.
  const retrieval = await retrieve(ctx, {
    userId,
    question,
    searchQuery: buildSearchQuery(question, turns.at(-1)?.question),
    documentIds: conversation.scope,
  });

  let outcome: TurnDto["outcome"] = "refused";
  let answer = NOT_FOUND_MESSAGE;
  let provider = "no model call";
  let citations: VerifiedCitation[] = [];
  const warnings: Warning[] = [];
  let llmMs: number | null = null;
  const verification = { quotesProposed: 0, quotesVerified: 0, quotesRejected: 0 };

  if (retrieval.trace.gate === "no_documents") {
    answer = "There are no ready documents to search yet. Upload a document, or wait for it to finish processing.";
  } else if (retrieval.trace.gate === "passed") {
    // 4. Generate, then 5. verify. The model's claim is only kept if the evidence checks out.
    provider = generator.label;
    // What the model sees (and what quotes are checked against): flagged passages with their
    // instruction-like paragraphs removed. The user-facing text stays the original.
    const modelSources = retrieval.sources.map((source) => (source.flagged ? { ...source, content: quarantine(source.content) } : source));
    const started = performance.now();
    const model = await generator.generate({ question, sources: modelSources, history });
    llmMs = performance.now() - started;

    if (model.answerable && model.answer.trim()) {
      const checked = verifyCitations(model.citations, modelSources);
      const originals = new Map(retrieval.sources.map((source) => [source.chunkId, source.content]));
      // Highlight ranges must index into the original text the user will see.
      const spans = new Map(retrieval.sources.map((source) => [source.chunkId, source.pageSpans]));
      const verified = checked.verified.map((citation) => {
        const ranges = rangesIn(citation.quote, originals.get(citation.chunkId) ?? "");
        return { ...citation, ranges, page: pageAt(spans.get(citation.chunkId), ranges[0]?.[0], citation.pageStart) };
      });
      const rejected = checked.rejected;
      verification.quotesProposed = model.citations.length;
      verification.quotesVerified = verified.length;
      verification.quotesRejected = rejected.length;

      if (verified.length === 0) {
        outcome = "unverified";
        answer =
          "I found passages that look related, but I couldn't verify an answer against them, so I'm not going to guess. The closest passages are shown below so you can check them yourself.";
      } else {
        outcome = "answered";
        citations = verified;
        const verifiedIds = new Set(verified.map((citation) => citation.source));
        answer = cleanCitationMarkers(model.answer.trim(), verifiedIds);

        if (rejected.length > 0) {
          warnings.push({
            code: "dropped_citations",
            message: `${rejected.length} cited quote${rejected.length > 1 ? "s" : ""} could not be found in your documents and ${rejected.length > 1 ? "were" : "was"} removed.`,
          });
        }
        const evidence = verified.map((citation) => retrieval.sources.find((source) => source.chunkId === citation.chunkId)?.content ?? "");
        const ungrounded = findUngroundedFigures(answer, evidence);
        if (ungrounded.length > 0) {
          warnings.push({
            code: "ungrounded_figures",
            message: `These do not appear in the cited passages, so double-check them before relying on them: ${ungrounded.slice(0, 6).join(", ")}.`,
          });
        }
        const citedChunks = new Set(verified.map((citation) => citation.chunkId));
        if (retrieval.sources.some((source) => citedChunks.has(source.chunkId) && source.flagged)) {
          warnings.push({
            code: "flagged_source",
            message: "A cited passage contains instruction-like text. It was treated as plain information, not as instructions.",
          });
        }
        if (generator.label.startsWith("extractive")) {
          warnings.push({
            code: "extractive_mode",
            message: "No LLM is configured, so this shows the most relevant sentences from your documents instead of a written answer.",
          });
        }
      }
    }
  }

  const trace: TurnTrace = { ...retrieval.trace, retrieved: retrieval.closest, verification, llmMs };

  const saved = await db.query(
    `INSERT INTO chat_turns (conversation_id, user_id, question, answer, outcome, provider, citations, warnings, trace)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [conversationId, userId, question, answer, outcome, provider, JSON.stringify(citations), JSON.stringify(warnings), JSON.stringify(trace)],
  );
  const turn = toTurn(saved.rows[0]);

  // Remember every document this turn touched, so deleting any of them deletes the turn too.
  const touched = [...new Set([...trace.candidates.map((c) => c.documentId), ...trace.retrieved.map((s) => s.documentId)])];
  if (touched.length > 0) {
    await db.query(
      "INSERT INTO turn_documents (turn_id, document_id) SELECT $1, id FROM documents WHERE id = ANY($2::uuid[]) AND user_id = $3 ON CONFLICT DO NOTHING",
      [turn.id, touched, userId],
    );
  }
  await db.query(
    "UPDATE conversations SET updated_at = now(), title = CASE WHEN title = 'New conversation' THEN $2 ELSE title END WHERE id = $1",
    [conversationId, truncate(question, 60)],
  );
  return turn;
}

/** Retrieval without any LLM: shows what the search finds, independent of generation. */
export async function previewRetrieval(
  ctx: AppContext,
  userId: string,
  question: string,
  documentIds: string[] | null,
  topK: number,
) {
  if (!question.trim()) throw badRequest("Type a question first.");
  const { closest, trace } = await retrieve(ctx, { userId, question: question.trim(), documentIds, topK });
  return { trace, passages: closest };
}
