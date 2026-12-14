import { normalizeWithMap } from "../lib/text.js";
import { pageAt } from "./chunking.js";

/**
 * Answer verification. The LLM is never trusted to tell us where an answer came from:
 *   - every citation must include a verbatim quote, and we check the quote really occurs in the
 *     retrieved passage (so citations cannot be invented or point at the wrong document);
 *   - every number, URL and e-mail address in the answer must appear in the cited evidence.
 * What the user sees as "source" always comes from our database, never from model text.
 */

export interface SourcePassage {
  /** 1-based id used in the prompt and in [n] markers. */
  id: number;
  chunkId: string;
  documentId: string;
  documentName: string;
  version: number;
  pageStart: number;
  pageEnd: number;
  content: string;
  flagged: boolean;
  /** Which page each stretch of `content` came from. */
  pageSpans?: { start: number; end: number; page: number }[];
}

export interface ModelCitation {
  source: number;
  quote: string;
}

export interface VerifiedCitation {
  source: number;
  chunkId: string;
  documentId: string;
  documentName: string;
  version: number;
  pageStart: number;
  pageEnd: number;
  /** The page the quoted words are actually on (a passage can straddle pages). */
  page: number;
  /** The quote as the model wrote it. */
  quote: string;
  /** Character ranges of the quote inside the passage text (found via chunkId), for highlighting. */
  ranges: [number, number][];
}

export interface RejectedCitation {
  source: number;
  quote: string;
  reason: string;
}

const MIN_QUOTE_CHARS = 10;

interface PreparedSource {
  source: SourcePassage;
  text: string;
  map: number[];
}

/** Where does `quote` occur in `content`? Used to highlight a verified quote in the original text. */
export function rangesIn(quote: string, content: string): [number, number][] {
  return locate(quote, { source: undefined as never, ...normalizeWithMap(content) }) ?? [];
}

function locate(quote: string, prepared: Omit<PreparedSource, "source"> & { source?: SourcePassage }): [number, number][] | null {
  // "..." inside a quote means "something omitted": each part must still occur verbatim.
  const segments = quote
    .split(/\.{3}|…/)
    .map((segment) => normalizeWithMap(segment).text)
    .filter((segment) => segment.length >= 6);
  if (segments.length === 0) return null;

  const ranges: [number, number][] = [];
  for (const segment of segments) {
    const at = prepared.text.indexOf(segment);
    if (at === -1) return null;
    ranges.push([prepared.map[at]!, prepared.map[at + segment.length - 1]! + 1]);
  }
  return ranges;
}

export function verifyCitations(
  citations: ModelCitation[],
  sources: SourcePassage[],
): { verified: VerifiedCitation[]; rejected: RejectedCitation[] } {
  const prepared: PreparedSource[] = sources.map((source) => ({ source, ...normalizeWithMap(source.content) }));
  const verified: VerifiedCitation[] = [];
  const rejected: RejectedCitation[] = [];
  const seen = new Set<string>();

  for (const citation of citations) {
    if (normalizeWithMap(citation.quote).text.length < MIN_QUOTE_CHARS) {
      rejected.push({ ...citation, reason: "quote too short to verify" });
      continue;
    }
    // Try the passage the model named first; if it mis-numbered, accept another retrieved passage
    // that really contains the quote (the attribution we show is the one we verified).
    const named = prepared.find((entry) => entry.source.id === citation.source);
    const candidates = named ? [named, ...prepared.filter((entry) => entry !== named)] : prepared;

    let matched = false;
    for (const candidate of candidates) {
      const ranges = locate(citation.quote, candidate);
      if (!ranges) continue;
      const key = `${candidate.source.id}:${ranges[0]![0]}`;
      if (!seen.has(key)) {
        seen.add(key);
        const { source } = candidate;
        verified.push({
          source: source.id,
          chunkId: source.chunkId,
          documentId: source.documentId,
          documentName: source.documentName,
          version: source.version,
          pageStart: source.pageStart,
          pageEnd: source.pageEnd,
          page: pageAt(source.pageSpans, ranges[0]?.[0], source.pageStart),
          quote: citation.quote,
          ranges,
        });
      }
      matched = true;
      break;
    }
    if (!matched) rejected.push({ ...citation, reason: "quote not found in the retrieved passages" });
  }
  return { verified, rejected };
}

const CITATION_MARKER = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

/** Remove [n] markers that point at sources we could not verify. */
export function cleanCitationMarkers(answer: string, verifiedSourceIds: Set<number>): string {
  return answer
    .replace(CITATION_MARKER, (_, ids: string) => {
      const kept = ids.split(",").map((id) => Number(id.trim())).filter((id) => verifiedSourceIds.has(id));
      return kept.length > 0 ? `[${kept.join(", ")}]` : "";
    })
    .replace(/[ \t]+([.,;:])/g, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
}

const NUMBER = /[$€£]?\d[\d,]*(?:\.\d+)?%?/g;

function numbersIn(text: string): string[] {
  return (text.replace(CITATION_MARKER, " ").match(NUMBER) ?? [])
    .map((raw) => raw.replace(/[$€£,%]/g, "").replace(/\.$/, ""))
    .filter((raw) => raw !== "")
    .map((raw) => String(Number(raw)));
}

/**
 * Figures in the answer that do not appear anywhere in the cited evidence. They may be the
 * model's arithmetic or a misread table, so the UI tells the user to double-check them.
 */
export function findUngroundedFigures(answer: string, evidence: string[]): string[] {
  const known = new Set(evidence.flatMap(numbersIn));
  const unknown = new Set<string>();
  for (const raw of answer.replace(CITATION_MARKER, " ").match(NUMBER) ?? []) {
    const cleaned = raw.replace(/[$€£,%]/g, "").replace(/\.$/, "");
    if (cleaned !== "" && !known.has(String(Number(cleaned)))) unknown.add(raw.replace(/\.$/, ""));
  }

  const evidenceText = evidence.join("\n").toLowerCase();
  for (const link of answer.match(/https?:\/\/[^\s)\]]+|[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? []) {
    if (!evidenceText.includes(link.toLowerCase().replace(/[.,;]$/, ""))) unknown.add(link);
  }
  return [...unknown];
}
