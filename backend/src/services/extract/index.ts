import path from "node:path";
import { extractDocx, extractPlainText } from "./office.js";
import { extractPdf } from "./pdf.js";
import { ExtractionError, type ExtractedDocument } from "./types.js";

export { ExtractionError, type ExtractedDocument } from "./types.js";

export type FileKind = "pdf" | "docx" | "text";

export const MIME_BY_KIND: Record<FileKind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  text: "text/plain",
};

/**
 * Decide what a file really is from its CONTENT (magic bytes), not from the client-supplied
 * MIME type or extension, which anyone can fake. The extension only disambiguates text formats.
 */
export function detectFileKind(buffer: Buffer, filename: string): FileKind | null {
  const extension = path.extname(filename).toLowerCase();
  if (buffer.subarray(0, 1024).includes("%PDF-")) return extension === ".pdf" ? "pdf" : null;
  if (buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return extension === ".docx" ? "docx" : null;
  if ([".txt", ".md", ".markdown"].includes(extension)) {
    const sample = buffer.subarray(0, 8192);
    if (sample.includes(0)) return null; // NUL bytes: a binary file renamed to .txt
    return "text";
  }
  return null;
}

export async function extractDocument(
  kind: FileKind,
  buffer: Buffer,
  options: { maxPages: number; onProgress?: (page: number, total: number) => void },
): Promise<ExtractedDocument> {
  const extracted =
    kind === "pdf" ? await extractPdf(buffer, options) : kind === "docx" ? await extractDocx(buffer) : extractPlainText(buffer);

  const hasText = extracted.blocks.length > 0;
  if (!hasText) {
    throw new ExtractionError(
      kind === "pdf"
        ? "No text could be extracted. This looks like a scanned PDF (images of pages). OCR is not supported yet."
        : "This file contains no readable text.",
    );
  }
  return extracted;
}
