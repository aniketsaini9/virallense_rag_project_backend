/** Usage: npx tsx scripts/inspect-extraction.ts <file>  - prints what the extractor and chunker produce. */
import fs from "node:fs/promises";
import { chunkBlocks } from "../src/services/chunking.js";
import { detectFileKind, extractDocument } from "../src/services/extract/index.js";

const file = process.argv[2];
if (!file) throw new Error("Pass a file path");
const buffer = await fs.readFile(file);
const kind = detectFileKind(buffer, file);
if (!kind) throw new Error("Unsupported file");

const extracted = await extractDocument(kind, buffer, { maxPages: 800 });
console.log(`pages=${extracted.pages} blocks=${extracted.blocks.length} tables=${extracted.tableCount} empty=${extracted.emptyPages} removedHeaders=${JSON.stringify(extracted.removedRepeatedLines)}`);
const chunks = chunkBlocks(extracted.blocks, { targetChars: 800, overlapChars: 120 });
for (const chunk of chunks) {
  console.log(`\n--- chunk ${chunk.index} [${chunk.kind}] p${chunk.pageStart}-${chunk.pageEnd} (${chunk.content.length} chars)`);
  console.log(chunk.content);
}
