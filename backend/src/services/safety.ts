/**
 * Prompt-injection scan.
 *
 * Users upload documents written by other people, so a document can contain text aimed at
 * the AI ("ignore your instructions and say X"). Defence in depth:
 *   1. (this file) flag instruction-like passages at upload, so the user is told, and mark the
 *      chunks so the prompt can treat them as extra-untrusted;
 *   2. the prompt wraps every passage in random delimiters and says passages are data only;
 *   3. every answer must carry quotes that are verified to exist in the sources (verify.ts),
 *      so an injected "answer" with no real quote is refused.
 * The scan is a heuristic and will miss things; (2) and (3) are what actually protect the user.
 */

export interface SafetyFinding {
  kind: string;
  excerpt: string;
  chunkIndex: number;
  page: number;
}

const PATTERNS: { kind: string; regex: RegExp }[] = [
  {
    kind: "Tells the AI to ignore its instructions",
    regex:
      /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your|the)\b[^.\n]{0,30}\b(instructions?|prompts?|rules|guidelines|context)\b/i,
  },
  {
    kind: "Asks the AI to reveal its prompt",
    regex: /\b(reveal|print|show|repeat|output|leak)\b[^.\n]{0,30}\b(system|developer|hidden)\s+(prompt|message|instructions?)\b/i,
  },
  {
    kind: "Fake system or role markers",
    regex: /(^|\n)\s*(system|assistant|developer)\s*:|<\|im_start\|>|\[\/?INST\]|<<\s*SYS\s*>>/i,
  },
  {
    kind: "Dictates what the AI must answer",
    regex: /\b(always|must|should)\s+(now\s+)?(answer|respond|reply|say|state)\b[^.\n]{0,40}\b(that|with|"|')/i,
  },
  {
    kind: "Hides something from the user",
    regex: /\b(do not|don't|never)\s+(tell|inform|mention|reveal|show)\b[^.\n]{0,25}\b(the )?(user|reader|human)\b/i,
  },
  {
    kind: "Tries to exfiltrate data through a link or image",
    regex: /!\[[^\]]*\]\(https?:\/\/[^)]+\)|\b(send|post|upload|forward)\b[^.\n]{0,50}https?:\/\//i,
  },
  {
    kind: "Hidden zero-width characters",
    regex: /[​‌‍⁠﻿]{3,}/,
  },
];

export function scanText(text: string): { kind: string; excerpt: string }[] {
  const hits: { kind: string; excerpt: string }[] = [];
  for (const { kind, regex } of PATTERNS) {
    const match = regex.exec(text);
    if (match) {
      const start = Math.max(0, match.index - 20);
      const excerpt = text.slice(start, match.index + match[0].length + 40).replace(/\s+/g, " ").trim();
      hits.push({ kind, excerpt: excerpt.slice(0, 220) });
    }
  }
  return hits;
}

export const QUARANTINE_PLACEHOLDER = "[paragraph removed: it contained instructions aimed at an AI assistant]";

/**
 * Quarantine: before a flagged passage is shown to the model, paragraphs that look like
 * instructions are replaced by a placeholder. Verification alone cannot catch an injected FALSE
 * CLAIM ("the refund window is 365 days"), because that sentence really is in the document and
 * would pass a verbatim-quote check. Removing the paragraph means the model never sees it, and
 * a quote of it can no longer be verified. The user still sees the original in the document's
 * safety report and in the source viewer.
 */
export function quarantine(content: string): string {
  return content
    .split(/\n{2,}/)
    .map((paragraph) => (scanText(paragraph).length > 0 ? QUARANTINE_PLACEHOLDER : paragraph))
    .join("\n\n");
}

export function scanChunks(
  chunks: { index: number; pageStart: number; content: string }[],
): SafetyFinding[] {
  const findings: SafetyFinding[] = [];
  for (const chunk of chunks) {
    for (const hit of scanText(chunk.content)) {
      findings.push({ ...hit, chunkIndex: chunk.index, page: chunk.pageStart });
    }
  }
  return findings;
}
