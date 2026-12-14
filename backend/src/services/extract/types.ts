import type { Block } from "./layout.js";

export interface ExtractedDocument {
  pages: number;
  /** false for formats without real pages (txt, docx): "pages" are then ~3000-character sections. */
  paged: boolean;
  blocks: Block[];
  /** Pages with (almost) no extractable text, typically scanned images. */
  emptyPages: number[];
  tableCount: number;
  removedRepeatedLines: string[];
}

/** A problem with the uploaded file itself. The message is shown to the user as-is. */
export class ExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtractionError";
  }
}
