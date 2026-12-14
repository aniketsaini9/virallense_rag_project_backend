import type { Block } from "./extract/layout.js";
import { tableRowToText } from "./extract/layout.js";

/**
 * Chunking: cut the document into passages small enough to embed and to quote.
 *
 *  - Prose is packed paragraph by paragraph (then sentence by sentence for long paragraphs)
 *    up to `targetChars`, so chunks end on natural boundaries instead of mid-sentence.
 *  - Consecutive prose chunks overlap by about `overlapChars`, so a fact that straddles a
 *    boundary still appears whole in one chunk.
 *  - Tables are never mixed with prose and never split mid-row. Every table chunk repeats the
 *    header row, so "| Laptop | 2 | $1,200 |" is never separated from "| Item | Qty | Price |".
 *  - Each chunk remembers the page(s) it came from; that is what citations show.
 */
/** `content.slice(start, end)` came from `page`. Lets a citation name the exact page of a quote. */
export interface PageSpan {
  start: number;
  end: number;
  page: number;
}

export interface ChunkDraft {
  index: number;
  pageStart: number;
  pageEnd: number;
  kind: "text" | "table";
  content: string;
  spans: PageSpan[];
}

/** The page that covers a character offset of a chunk, or `fallback` when unknown. */
export function pageAt(spans: PageSpan[] | undefined, offset: number | undefined, fallback: number): number {
  if (!spans || offset === undefined) return fallback;
  return spans.find((span) => offset >= span.start && offset < span.end)?.page ?? fallback;
}

function mergeSpans(spans: PageSpan[]): PageSpan[] {
  const merged: PageSpan[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && last.page === span.page) last.end = span.end;
    else merged.push({ ...span });
  }
  return merged;
}

export interface ChunkOptions {
  targetChars: number;
  overlapChars: number;
}

interface Piece {
  text: string;
  page: number;
  /** Text put before this piece when joining: paragraphs are separated by a blank line. */
  joiner: string;
}

const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[A-Z0-9"'(\[])/;

/** Hard-split an over-long run of text at word boundaries. */
function splitByWords(text: string, max: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/)) {
    if (current && current.length + 1 + word.length > max) {
      parts.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function toPieces(block: Extract<Block, { kind: "text" }>, max: number): Piece[] {
  if (block.text.length <= max) return [{ text: block.text, page: block.page, joiner: "\n\n" }];
  const sentences = block.text.split(SENTENCE_BREAK).flatMap((sentence) => (sentence.length > max ? splitByWords(sentence, max) : [sentence]));
  return sentences.map((sentence, i) => ({ text: sentence, page: block.page, joiner: i === 0 ? "\n\n" : " " }));
}

const bufferLength = (pieces: Piece[]) =>
  pieces.reduce((sum, piece, i) => sum + piece.text.length + (i === 0 ? 0 : piece.joiner.length), 0);

const bufferText = (pieces: Piece[]) => pieces.reduce((out, piece, i) => out + (i === 0 ? "" : piece.joiner) + piece.text, "");

/** The last ~`overlap` characters of a chunk, starting at a sentence (or at least a word) boundary. */
function overlapTail(pieces: Piece[], overlap: number): Piece | undefined {
  if (overlap <= 0 || pieces.length === 0) return undefined;
  const text = bufferText(pieces);
  if (text.length <= overlap) return undefined; // the whole chunk is smaller than the overlap
  let tail = text.slice(-overlap);
  const sentenceStart = tail.search(/(?<=[.!?]\s)[A-Z0-9"'(\[]/);
  if (sentenceStart > 0) tail = tail.slice(sentenceStart);
  else tail = tail.slice(tail.indexOf(" ") + 1); // otherwise start at a whole word
  tail = tail.trim();
  return tail ? { text: tail, page: pieces.at(-1)!.page, joiner: "\n\n" } : undefined;
}

export function chunkBlocks(blocks: Block[], options: ChunkOptions): ChunkDraft[] {
  const { targetChars, overlapChars } = options;
  const chunks: ChunkDraft[] = [];

  let buffer: Piece[] = [];
  let hasNewContent = false; // false while the buffer holds only the overlap carried from the last chunk

  const emitText = () => {
    if (buffer.length === 0 || !hasNewContent) return;
    const content = bufferText(buffer).trim();
    if (content) {
      // Offsets of each piece inside `content` (the first piece has no leading joiner).
      let offset = 0;
      const spans = buffer.map((piece, i) => {
        if (i > 0) offset += piece.joiner.length;
        const span = { start: offset, end: offset + piece.text.length, page: piece.page };
        offset = span.end;
        return span;
      });
      chunks.push({
        index: chunks.length,
        pageStart: Math.min(...buffer.map((piece) => piece.page)),
        pageEnd: Math.max(...buffer.map((piece) => piece.page)),
        kind: "text",
        content,
        spans: mergeSpans(spans),
      });
    }
  };

  for (const block of blocks) {
    if (block.kind === "table") {
      emitText();
      buffer = [];
      hasNewContent = false;
      chunkTable(block, targetChars, chunks);
      continue;
    }

    for (const piece of toPieces(block, targetChars)) {
      const projected = bufferLength(buffer) + (buffer.length ? piece.joiner.length : 0) + piece.text.length;
      if (buffer.length > 0 && hasNewContent && projected > targetChars) {
        emitText();
        const tail = overlapTail(buffer, overlapChars);
        buffer = tail ? [tail] : [];
        hasNewContent = false;
      }
      buffer.push(piece);
      hasNewContent = true;
    }
  }
  emitText();
  return chunks;
}

function chunkTable(block: Extract<Block, { kind: "table" }>, targetChars: number, chunks: ChunkDraft[]): void {
  const header = tableRowToText(block.rows[0]!);
  const body = block.rows.slice(1);
  if (body.length === 0) {
    chunks.push({
      index: chunks.length,
      pageStart: block.page,
      pageEnd: block.page,
      kind: "table",
      content: header,
      spans: [{ start: 0, end: header.length, page: block.page }],
    });
    return;
  }

  let lines: string[] = [];
  let pages: number[] = [];
  const emit = () => {
    if (lines.length === 0) return;
    // The header repeats in every chunk; it is attributed to the page of the chunk's first row.
    let offset = header.length;
    const spans: PageSpan[] = [{ start: 0, end: header.length, page: pages[0]! }];
    lines.forEach((line, i) => {
      spans.push({ start: offset + 1, end: offset + 1 + line.length, page: pages[i]! });
      offset += 1 + line.length;
    });
    chunks.push({
      index: chunks.length,
      pageStart: Math.min(...pages),
      pageEnd: Math.max(...pages),
      kind: "table",
      content: [header, ...lines].join("\n"),
      spans: mergeSpans(spans),
    });
    lines = [];
    pages = [];
  };

  body.forEach((row, i) => {
    const line = tableRowToText(row);
    const size = header.length + lines.reduce((sum, l) => sum + l.length + 1, 0) + line.length + 1;
    if (lines.length > 0 && size > targetChars) emit();
    lines.push(line);
    pages.push(block.rowPages[i + 1] ?? block.page);
  });
  emit();
}
