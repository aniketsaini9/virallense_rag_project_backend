import mammoth from "mammoth";
import type { Block } from "./layout.js";
import { ExtractionError, type ExtractedDocument } from "./types.js";

/** Formats without real pages are cut into sections of about this many characters. */
const SECTION_CHARS = 3000;

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");
}

const stripTags = (html: string) => decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** Assign each block a virtual page number so citations can still say "section 3". */
function paginate(blocks: Omit<Block, "page">[] | Block[]): { blocks: Block[]; pages: number } {
  let chars = 0;
  const out: Block[] = (blocks as Block[]).map((block) => {
    const page = Math.floor(chars / SECTION_CHARS) + 1;
    chars += block.kind === "text" ? block.text.length : block.rows.flat().join(" ").length;
    return block.kind === "table"
      ? { ...block, page, pageEnd: page, rowPages: block.rows.map(() => page) }
      : { ...block, page };
  });
  return { blocks: out, pages: Math.max(1, Math.floor(chars / SECTION_CHARS) + 1) };
}

function finish(blocks: Block[]): ExtractedDocument {
  const { blocks: paginated, pages } = paginate(blocks);
  const hasText = paginated.some((block) => (block.kind === "text" ? block.text.length : block.rows.length) > 0);
  if (!hasText) throw new ExtractionError("This file contains no readable text.");
  return {
    pages,
    paged: false,
    blocks: paginated,
    emptyPages: [],
    tableCount: paginated.filter((block) => block.kind === "table").length,
    removedRepeatedLines: [],
  };
}

export async function extractDocx(buffer: Buffer): Promise<ExtractedDocument> {
  let html: string;
  try {
    html = (await mammoth.convertToHtml({ buffer })).value;
  } catch {
    throw new ExtractionError("This file could not be read as a Word document. It may be corrupted.");
  }

  // mammoth's HTML is small and regular: paragraphs, headings, list items and tables.
  const blocks: Block[] = [];
  const pattern = /<table[\s\S]*?<\/table>|<(p|h[1-6]|li)\b[^>]*>[\s\S]*?<\/\1>/g;
  for (const match of html.matchAll(pattern)) {
    const piece = match[0];
    if (piece.startsWith("<table")) {
      const rows = [...piece.matchAll(/<tr\b[\s\S]*?<\/tr>/g)]
        .map((row) => [...row[0].matchAll(/<t[dh]\b[\s\S]*?<\/t[dh]>/g)].map((cell) => stripTags(cell[0])))
        .filter((row) => row.some((cell) => cell !== ""));
      if (rows.length > 0) blocks.push({ kind: "table", rows, rowPages: rows.map(() => 1), page: 1, pageEnd: 1 });
    } else {
      const text = stripTags(piece);
      if (text) blocks.push({ kind: "text", text, page: 1 });
    }
  }
  return finish(blocks);
}

const isTableLine = (line: string) => /^\s*\|.*\|\s*$/.test(line);
const isSeparatorRow = (line: string) => /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-");

export function extractPlainText(buffer: Buffer): ExtractedDocument {
  const text = buffer.toString("utf8").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const blocks: Block[] = [];
  for (const paragraph of text.split(/\n{2,}/)) {
    const lines = paragraph.split("\n").filter((line) => line.trim() !== "");
    if (lines.length === 0) continue;

    if (lines.length >= 2 && lines.every((line) => isTableLine(line) || isSeparatorRow(line))) {
      const rows = lines
        .filter((line) => !isSeparatorRow(line))
        .map((line) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()));
      blocks.push({ kind: "table", rows, rowPages: rows.map(() => 1), page: 1, pageEnd: 1 });
    } else {
      // Keep list items and headings on their own lines; join soft-wrapped prose.
      const joined = lines.reduce(
        (acc, line) => (acc === "" ? line.trim() : /^\s*([-*•]|\d+[.)]|#{1,6}\s)/.test(line) ? `${acc}\n${line.trim()}` : `${acc} ${line.trim()}`),
        "",
      );
      blocks.push({ kind: "text", text: joined, page: 1 });
    }
  }
  return finish(blocks);
}
