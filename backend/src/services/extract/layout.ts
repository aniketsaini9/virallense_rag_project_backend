/**
 * Layout reconstruction for PDF text.
 *
 * A PDF does not store "paragraphs" or "tables". It stores positioned snippets of text
 * ("draw 'Qty' at x=120,y=640"). Naively concatenating them in file order scrambles tables:
 * a row like  `Laptop   2   $1,200`  can come out as three unrelated fragments, and then an
 * answer such as "how many laptops?" has nothing sensible to retrieve.
 *
 * So we rebuild structure from geometry:
 *   1. group snippets that share a baseline into LINES;
 *   2. inside a line, a gap wider than about one character height is a COLUMN break;
 *   3. consecutive lines that each have 2+ columns form a TABLE, kept as rows of cells;
 *   4. everything else is joined into PARAGRAPHS (using vertical gaps).
 * This is a heuristic, not a layout engine. Known limits are listed in docs/DECISIONS.md.
 *
 * Everything here is pure (no I/O) so it can be unit-tested without a PDF.
 */

export interface RawItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Cell {
  text: string;
  x0: number;
  x1: number;
}

export interface Line {
  y: number;
  height: number;
  cells: Cell[];
}

export type Block =
  | { kind: "text"; text: string; page: number }
  // rowPages[i] is the page that rows[i] appeared on (a table can continue across pages).
  | { kind: "table"; rows: string[][]; rowPages: number[]; page: number; pageEnd: number };

const median = (values: number[], fallback: number): number => {
  if (values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/** Steps 1 and 2: positioned snippets -> lines made of cells. */
export function buildLines(rawItems: RawItem[]): Line[] {
  const items = rawItems.filter((item) => item.str.trim() !== "");
  items.sort((a, b) => b.y - a.y || a.x - b.x); // PDF y grows upwards: top of page first

  const groups: RawItem[][] = [];
  for (const item of items) {
    const group = groups.at(-1);
    const reference = group?.[0];
    const tolerance = reference ? Math.max(2, 0.4 * Math.max(item.height, reference.height)) : 0;
    if (group && reference && Math.abs(item.y - reference.y) <= tolerance) group.push(item);
    else groups.push([item]);
  }

  return groups.map((group) => {
    group.sort((a, b) => a.x - b.x);
    const height = median(group.map((item) => item.height).filter((h) => h > 0), 10);
    const columnGap = Math.max(height * 1.0, 6);
    const spaceGap = height * 0.12;

    const cells: Cell[] = [];
    let current: Cell = { text: group[0]!.str, x0: group[0]!.x, x1: group[0]!.x + group[0]!.width };
    for (const item of group.slice(1)) {
      const gap = item.x - current.x1;
      if (gap > columnGap) {
        cells.push(current);
        current = { text: item.str, x0: item.x, x1: item.x + item.width };
      } else {
        const needsSpace = gap > spaceGap && !current.text.endsWith(" ") && !item.str.startsWith(" ");
        current.text += (needsSpace ? " " : "") + item.str;
        current.x1 = Math.max(current.x1, item.x + item.width);
      }
    }
    cells.push(current);
    for (const cell of cells) cell.text = cell.text.replace(/\s+/g, " ").trim();
    return { y: group[0]!.y, height, cells: cells.filter((cell) => cell.text !== "") };
  }).filter((line) => line.cells.length > 0);
}

export const lineText = (line: Line): string => line.cells.map((cell) => cell.text).join(" ");

/**
 * Remove running headers/footers ("ACME Confidential", "Page 3 of 40"): a line that appears at
 * the top or bottom of at least half the pages is not content, and would pollute every search.
 */
export function stripRepeatedLines(pages: Line[][]): { pages: Line[][]; removed: string[] } {
  const signature = (line: Line) => lineText(line).toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  const edgeLines = (lines: Line[]) => [...lines.slice(0, 2), ...lines.slice(-2)];

  // A bare page number ("7", "Page 7", "7 / 40") at the top or bottom is never content.
  const PAGE_NUMBER = /^(page\s+)?\d+(\s*(of|\/)\s*\d+)?$/i;
  const withoutPageNumbers = pages.map((lines) => {
    const edge = new Set(edgeLines(lines));
    return lines.filter((line) => !(edge.has(line) && PAGE_NUMBER.test(lineText(line).trim())));
  });
  if (pages.length < 3) return { pages: withoutPageNumbers, removed: [] };
  pages = withoutPageNumbers;

  const counts = new Map<string, number>();
  for (const lines of pages) {
    for (const key of new Set(edgeLines(lines).map(signature))) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.5));
  const repeated = new Set([...counts].filter(([key, count]) => key.length > 0 && count >= threshold).map(([key]) => key));
  if (repeated.size === 0) return { pages, removed: [] };

  return {
    pages: pages.map((lines) => {
      const edge = new Set(edgeLines(lines));
      return lines.filter((line) => !(edge.has(line) && repeated.has(signature(line))));
    }),
    removed: [...repeated],
  };
}

const BULLET = /^([-•*▪◦●]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])\s/;

/** Make a run of table lines rectangular. Rows with a different cell count are placed by x position. */
export function alignRows(lines: Line[]): string[][] {
  const frequency = new Map<number, number>();
  for (const line of lines) frequency.set(line.cells.length, (frequency.get(line.cells.length) ?? 0) + 1);
  const columns = [...frequency].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0];
  const anchor = lines.find((line) => line.cells.length === columns)!;
  const columnStarts = anchor.cells.map((cell) => cell.x0);

  return lines.map((line) => {
    if (line.cells.length === columns) return line.cells.map((cell) => cell.text);
    const row = Array<string>(columns).fill("");
    for (const cell of line.cells) {
      let best = 0;
      for (let c = 1; c < columns; c++) {
        if (Math.abs(columnStarts[c]! - cell.x0) < Math.abs(columnStarts[best]! - cell.x0)) best = c;
      }
      row[best] = row[best] ? `${row[best]} ${cell.text}` : cell.text;
    }
    return row;
  });
}

/** Steps 3 and 4: lines -> tables and paragraphs. */
export function buildBlocks(lines: Line[], page: number): Block[] {
  const spacings = lines.slice(1).map((line, i) => lines[i]!.y - line.y).filter((dy) => dy > 0);
  // Normal line pitch = a low percentile of the gaps, so the paragraph gaps themselves don't skew it.
  const spacing = [...spacings].sort((a, b) => a - b)[Math.floor(spacings.length * 0.3)] ?? 12;

  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let lastParagraphLine: Line | undefined;

  const flushParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: "text", text: paragraph.join(" ").replace(/\s+/g, " ").trim(), page });
    paragraph = [];
    lastParagraphLine = undefined;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    if (line.cells.length >= 2) {
      // Collect the run of table rows. A single-cell line right below a row, sitting under one of
      // its cells, is the wrapped second line of that cell ("Monthly" / "allowance"): merge it.
      const run: Line[] = [{ ...line, cells: line.cells.map((cell) => ({ ...cell })) }];
      let end = i + 1;
      while (end < lines.length) {
        const next = lines[end]!;
        const previous = run.at(-1)!;
        if (next.cells.length >= 2) {
          run.push({ ...next, cells: next.cells.map((cell) => ({ ...cell })) });
        } else if (next.cells.length === 1 && previous.y - next.y <= next.height * 1.5) {
          const wrapped = next.cells[0]!;
          const above = previous.cells.find((cell) => wrapped.x0 < cell.x1 && wrapped.x1 > cell.x0);
          if (!above) break;
          above.text = `${above.text} ${wrapped.text}`;
          above.x0 = Math.min(above.x0, wrapped.x0);
          above.x1 = Math.max(above.x1, wrapped.x1);
        } else {
          break;
        }
        end++;
      }
      if (run.length >= 2) {
        flushParagraph();
        const rows = alignRows(run);
        blocks.push({ kind: "table", rows, rowPages: rows.map(() => page), page, pageEnd: page });
        i = end;
        continue;
      }
    }

    const text = lineText(line);
    const verticalGap = lastParagraphLine ? lastParagraphLine.y - line.y : 0;
    // A change of font size means a heading starts or ends: keep headings as their own block.
    const sizeRatio = lastParagraphLine ? line.height / lastParagraphLine.height : 1;
    const fontChanged = sizeRatio > 1.15 || sizeRatio < 0.87;
    if (paragraph.length > 0 && (verticalGap > spacing * 1.6 || BULLET.test(text) || fontChanged)) flushParagraph();

    const previous = paragraph.at(-1);
    if (previous && /[A-Za-z]-$/.test(previous) && /^[a-z]/.test(text)) {
      paragraph[paragraph.length - 1] = previous.slice(0, -1) + text; // re-join a hyphenated word
    } else {
      paragraph.push(text);
    }
    lastParagraphLine = line;
    i++;
  }
  flushParagraph();
  return blocks;
}

/** A table that continues on the next page is one table, not two. Drops a repeated header row. */
export function mergeContinuedTables(blocks: Block[]): Block[] {
  const merged: Block[] = [];
  for (const block of blocks) {
    const previous = merged.at(-1);
    if (
      block.kind === "table" &&
      previous?.kind === "table" &&
      block.page === previous.pageEnd + 1 &&
      block.rows[0]!.length === previous.rows[0]!.length
    ) {
      const sameHeader = block.rows[0]!.join("|").toLowerCase() === previous.rows[0]!.join("|").toLowerCase();
      const skip = sameHeader ? 1 : 0;
      previous.rows.push(...block.rows.slice(skip));
      previous.rowPages.push(...block.rowPages.slice(skip));
      previous.pageEnd = block.pageEnd;
    } else {
      merged.push(block);
    }
  }
  return merged;
}

export const tableRowToText = (row: string[]): string => `| ${row.join(" | ")} |`;
