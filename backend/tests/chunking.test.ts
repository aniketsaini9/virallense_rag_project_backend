import { describe, expect, it } from "vitest";
import { chunkBlocks, pageAt } from "../src/services/chunking.js";
import type { Block } from "../src/services/extract/layout.js";

const text = (content: string, page = 1): Block => ({ kind: "text", text: content, page });
const sentence = (n: number) => `Sentence number ${n} talks about subject ${n} in some detail.`;
const para = (from: number, count: number) => Array.from({ length: count }, (_, i) => sentence(from + i)).join(" ");

describe("chunkBlocks", () => {
  it("returns nothing for no content", () => {
    expect(chunkBlocks([], { targetChars: 800, overlapChars: 100 })).toEqual([]);
  });

  it("keeps a short document as one chunk", () => {
    const chunks = chunkBlocks([text("Just one short paragraph.")], { targetChars: 800, overlapChars: 100 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ index: 0, pageStart: 1, pageEnd: 1, kind: "text" });
  });

  it("numbers chunks sequentially and keeps every chunk within the target (long single paragraph)", () => {
    const chunks = chunkBlocks([text(para(1, 40))], { targetChars: 400, overlapChars: 60 });
    expect(chunks.length).toBeGreaterThan(3);
    chunks.forEach((chunk, i) => {
      expect(chunk.index).toBe(i);
      expect(chunk.content.length).toBeLessThanOrEqual(400 + 60 + 4);
    });
  });

  it("overlaps consecutive chunks so a boundary fact is never cut in half", () => {
    const chunks = chunkBlocks([text(para(1, 30))], { targetChars: 400, overlapChars: 100 });
    for (let i = 1; i < chunks.length; i++) {
      const previousWords = chunks[i - 1]!.content.split(/\s+/);
      const firstWordsOfNext = chunks[i]!.content.split(/\s+/).slice(0, 4).join(" ");
      expect(previousWords.join(" ")).toContain(firstWordsOfNext);
    }
  });

  it("does not overlap when overlap is 0", () => {
    const chunks = chunkBlocks([text(para(1, 30))], { targetChars: 400, overlapChars: 0 });
    const all = chunks.map((chunk) => chunk.content).join(" ");
    expect(all.match(/Sentence number 7 /g)).toHaveLength(1);
  });

  it("covers all the content: every sentence appears in at least one chunk", () => {
    const chunks = chunkBlocks([text(para(1, 50))], { targetChars: 500, overlapChars: 80 });
    const joined = chunks.map((chunk) => chunk.content).join("\n");
    for (let n = 1; n <= 50; n++) expect(joined).toContain(`Sentence number ${n} talks`);
  });

  it("tracks the page range of a chunk that spans pages", () => {
    const chunks = chunkBlocks([text("A".repeat(300), 4), text("B".repeat(300), 5)], { targetChars: 800, overlapChars: 50 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ pageStart: 4, pageEnd: 5 });
  });

  it("records which page each stretch of a chunk came from, so a quote's exact page is known", () => {
    const chunks = chunkBlocks([text("First page words.", 4), text("Second page words.", 5)], { targetChars: 800, overlapChars: 50 });
    const [chunk] = chunks;
    expect(chunk!.content).toBe("First page words.\n\nSecond page words.");
    expect(pageAt(chunk!.spans, chunk!.content.indexOf("First"), 0)).toBe(4);
    expect(pageAt(chunk!.spans, chunk!.content.indexOf("Second"), 0)).toBe(5);
    expect(pageAt(chunk!.spans, undefined, 9)).toBe(9); // unknown offset falls back
  });

  it("attributes every row of a multi-page table chunk to its own page", () => {
    const table: Block = { kind: "table", rows: [["h"], ["r1"], ["r2"]], rowPages: [1, 1, 2], page: 1, pageEnd: 2 };
    const [chunk] = chunkBlocks([table], { targetChars: 800, overlapChars: 50 });
    expect(pageAt(chunk!.spans, chunk!.content.indexOf("r1"), 0)).toBe(1);
    expect(pageAt(chunk!.spans, chunk!.content.indexOf("r2"), 0)).toBe(2);
  });

  it("hard-splits a huge unbroken run of text", () => {
    const chunks = chunkBlocks([text(Array(400).fill("word").join(" "))], { targetChars: 300, overlapChars: 30 });
    expect(chunks.length).toBeGreaterThan(4);
  });

  it("puts tables in their own chunks, never mixed with prose", () => {
    const table: Block = { kind: "table", rows: [["h1", "h2"], ["a", "b"]], rowPages: [2, 2], page: 2, pageEnd: 2 };
    const chunks = chunkBlocks([text("Intro text.", 2), table, text("Outro text.", 2)], { targetChars: 800, overlapChars: 50 });
    expect(chunks.map((chunk) => chunk.kind)).toEqual(["text", "table", "text"]);
    expect(chunks[1]!.content).toBe("| h1 | h2 |\n| a | b |");
  });
});
