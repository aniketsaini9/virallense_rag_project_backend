import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildBlocks, buildLines, mergeContinuedTables, stripRepeatedLines, type Block, type Line, type RawItem } from "./layout.js";
import { ExtractionError, type ExtractedDocument } from "./types.js";

/** Pages with fewer characters than this are treated as "no text" (scanned image, blank page). */
const MIN_CHARS_PER_PAGE = 20;

export interface PdfOptions {
  maxPages: number;
  onProgress?: (page: number, total: number) => void;
}

export async function extractPdf(buffer: Buffer, options: PdfOptions): Promise<ExtractedDocument> {
  // pdf.js may take ownership of the bytes, so hand it a private copy.
  const data = new Uint8Array(buffer);
  const task = getDocument({ data, disableFontFace: true, useSystemFonts: false, verbosity: 0 });

  let pdf;
  try {
    pdf = await task.promise;
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === "PasswordException") {
      throw new ExtractionError("This PDF is password-protected. Remove the password and upload it again.");
    }
    throw new ExtractionError("This file could not be read as a PDF. It may be corrupted.");
  }

  try {
    if (pdf.numPages > options.maxPages) {
      throw new ExtractionError(`This PDF has ${pdf.numPages} pages; the limit is ${options.maxPages}.`);
    }

    const pageLines: Line[][] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const items: RawItem[] = [];
      for (const item of content.items) {
        if (!("str" in item)) continue; // marked-content markers carry no text
        items.push({
          str: item.str,
          x: item.transform[4]!,
          y: item.transform[5]!,
          width: item.width,
          height: item.height || Math.abs(item.transform[3]!),
        });
      }
      pageLines.push(buildLines(items));
      page.cleanup();
      options.onProgress?.(pageNumber, pdf.numPages);
    }

    const { pages, removed } = stripRepeatedLines(pageLines);
    const blocks: Block[] = [];
    const emptyPages: number[] = [];
    pages.forEach((lines, index) => {
      const pageBlocks = buildBlocks(lines, index + 1);
      const chars = pageBlocks.reduce(
        (sum, block) => sum + (block.kind === "text" ? block.text.length : block.rows.flat().join("").length),
        0,
      );
      if (chars < MIN_CHARS_PER_PAGE) emptyPages.push(index + 1);
      blocks.push(...pageBlocks);
    });

    const merged = mergeContinuedTables(blocks);
    return {
      pages: pdf.numPages,
      paged: true,
      blocks: merged,
      emptyPages,
      tableCount: merged.filter((block) => block.kind === "table").length,
      removedRepeatedLines: removed,
    };
  } finally {
    await task.destroy();
  }
}
