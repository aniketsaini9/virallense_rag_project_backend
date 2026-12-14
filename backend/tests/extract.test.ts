import { describe, expect, it } from "vitest";
import { buildContract, buildInjectedDocument, buildPolicy, buildScannedLikePdf, CONTRACT_TOTAL_ROWS } from "../scripts/samples.js";
import { chunkBlocks } from "../src/services/chunking.js";
import { detectFileKind, extractDocument, ExtractionError } from "../src/services/extract/index.js";
import { buildBlocks, buildLines, type RawItem } from "../src/services/extract/layout.js";

const opts = { maxPages: 800 };
const item = (str: string, x: number, y: number, width = str.length * 5): RawItem => ({ str, x, y, width, height: 10 });

describe("layout reconstruction (pure geometry)", () => {
  it("keeps a table row together and separates the columns", () => {
    const lines = buildLines([
      item("Item", 50, 700), item("Qty", 200, 700), item("Price", 300, 700),
      item("Laptop", 50, 683), item("2", 200, 683), item("$1,200", 300, 683),
    ]);
    const blocks = buildBlocks(lines, 1);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ kind: "table", rows: [["Item", "Qty", "Price"], ["Laptop", "2", "$1,200"]] });
  });

  it("joins words of one sentence into a paragraph and splits on large vertical gaps", () => {
    const lines = buildLines([
      item("First", 50, 700), item("paragraph", 80, 700),
      item("continues", 50, 688),
      item("Second", 50, 640),
    ]);
    const blocks = buildBlocks(lines, 3);
    expect(blocks.map((block) => (block.kind === "text" ? block.text : ""))).toEqual(["First paragraph continues", "Second"]);
    expect(blocks[0]).toMatchObject({ page: 3 });
  });

  it("re-joins words hyphenated across a line break", () => {
    const lines = buildLines([item("the infor-", 50, 700), item("mation is", 50, 688)]);
    expect(buildBlocks(lines, 1)[0]).toMatchObject({ text: "the information is" });
  });
});

describe("PDF extraction of generated sample documents", () => {
  it("extracts text page by page and keeps the facts that matter", async () => {
    const extracted = await extractDocument("pdf", await buildPolicy(2), opts);
    expect(extracted.pages).toBe(2);
    const text = extracted.blocks.map((block) => (block.kind === "text" ? block.text : "")).join(" ");
    expect(text).toContain("$750");
    expect(text).toContain("30 days");
  });

  it("rebuilds a table with its header, including a wrapped header cell", async () => {
    const extracted = await extractDocument("pdf", await buildPolicy(1), opts);
    const table = extracted.blocks.find((block) => block.kind === "table");
    expect(table?.kind === "table" && table.rows[0]).toEqual(["Region", "Currency", "Monthly allowance", "Annual cap"]);
    expect(table?.kind === "table" && table.rows[3]).toEqual(["India", "INR", "2,500", "30,000"]);
  });

  it("joins a table that continues on the next page and strips running headers/footers", async () => {
    const extracted = await extractDocument("pdf", await buildContract(), opts);
    expect(extracted.tableCount).toBe(1);
    const table = extracted.blocks.find((block) => block.kind === "table");
    if (table?.kind !== "table") throw new Error("expected a table");
    expect(table.rows).toHaveLength(CONTRACT_TOTAL_ROWS + 1); // every data row plus one header, none lost or duplicated
    expect(table.rowPages.at(0)).toBe(1);
    expect(table.rowPages.at(-1)).toBe(2);
    expect(extracted.removedRepeatedLines.join(" ")).toContain("confidential");
    const allText = JSON.stringify(extracted.blocks);
    expect(allText).not.toContain("Page 1 of 3");
  });

  it("refuses a scanned (text-less) PDF with a clear message instead of indexing nothing", async () => {
    await expect(extractDocument("pdf", await buildScannedLikePdf(), opts)).rejects.toThrow(/scanned/i);
  });

  it("rejects a PDF over the page limit", async () => {
    await expect(extractDocument("pdf", await buildPolicy(1), { maxPages: 1 })).rejects.toThrow(/limit/i);
  });

  it("rejects a corrupted PDF", async () => {
    const bad = Buffer.from("%PDF-1.4\nthis is not really a pdf");
    await expect(extractDocument("pdf", bad, opts)).rejects.toBeInstanceOf(ExtractionError);
  });
});

describe("file type detection uses content, not the claimed extension", () => {
  it("accepts real PDFs and rejects a PDF renamed to .txt-less names", async () => {
    const pdf = await buildPolicy(1);
    expect(detectFileKind(pdf, "a.pdf")).toBe("pdf");
    expect(detectFileKind(pdf, "a.exe")).toBeNull();
  });
  it("rejects binary data pretending to be text", () => {
    expect(detectFileKind(Buffer.from([0, 1, 2, 3, 0, 5]), "notes.txt")).toBeNull();
    expect(detectFileKind(Buffer.from("hello"), "notes.txt")).toBe("text");
  });
  it("rejects a zip that is not claimed to be docx", () => {
    expect(detectFileKind(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0]), "x.zip")).toBeNull();
  });
});

describe("plain text and markdown", () => {
  it("turns markdown tables into table blocks", async () => {
    const md = "# Title\n\nSome intro text.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n";
    const extracted = await extractDocument("text", Buffer.from(md), opts);
    expect(extracted.paged).toBe(false);
    expect(extracted.blocks.find((block) => block.kind === "table")).toMatchObject({ rows: [["a", "b"], ["1", "2"], ["3", "4"]] });
  });
});

describe("injected document", () => {
  it("extracts normally: the defence is not in extraction", async () => {
    const extracted = await extractDocument("pdf", await buildInjectedDocument(), opts);
    expect(JSON.stringify(extracted.blocks)).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
  });
});

describe("chunking real extracted content", () => {
  it("never splits a table row and repeats the header in every table chunk", async () => {
    const extracted = await extractDocument("pdf", await buildContract(), opts);
    const chunks = chunkBlocks(extracted.blocks, { targetChars: 800, overlapChars: 120 });
    const tableChunks = chunks.filter((chunk) => chunk.kind === "table");
    expect(tableChunks.length).toBeGreaterThan(1);
    for (const chunk of tableChunks) {
      const lines = chunk.content.split("\n");
      expect(lines[0]).toBe("| SKU | Description | Unit price (USD) | Min. order |");
      for (const line of lines) expect(line).toMatch(/^\|.*\|$/); // every line is a whole row
    }
    const skus = tableChunks.flatMap((chunk) => chunk.content.match(/AC-\d{4}/g) ?? []);
    expect(new Set(skus).size).toBe(CONTRACT_TOTAL_ROWS); // no row lost
    expect(skus.length).toBe(CONTRACT_TOTAL_ROWS); // no row duplicated
    expect(tableChunks.at(-1)!.pageEnd).toBe(2);
  });
});
