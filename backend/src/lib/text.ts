/**
 * Loose text normalisation used to check that a quoted passage really exists in a source.
 * Lower-cases, and turns every run of non-alphanumeric characters (spaces, newlines, pipes of
 * table rows, punctuation, hyphenation quirks from PDF extraction) into a single space.
 *
 * `map[i]` is the index in the ORIGINAL string of normalised character `i`, so a match found
 * in normalised text can be turned back into a highlight range in the original text.
 */
export interface NormalizedText {
  text: string;
  map: number[];
}

export function normalizeWithMap(input: string): NormalizedText {
  const out: string[] = [];
  const map: number[] = [];
  let pendingSpace = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!.toLowerCase();
    if (/[\p{L}\p{N}]/u.test(char)) {
      if (pendingSpace && out.length > 0) {
        out.push(" ");
        map.push(i);
      }
      pendingSpace = false;
      out.push(char);
      map.push(i);
    } else {
      pendingSpace = true;
    }
  }
  return { text: out.join(""), map };
}

export function normalize(input: string): string {
  return normalizeWithMap(input).text;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Rough token estimate (English averages ~4 characters per token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
