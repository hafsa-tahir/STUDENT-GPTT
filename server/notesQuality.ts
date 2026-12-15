/**
 * Deterministic document-cleaning, structure-extraction, coverage-checking,
 * filler-rejection, and deduplication utilities for the Notes Maker pipeline.
 */

export interface NoteSectionLike {
  heading: string;
  explanation: string;
  bullets: string[];
  diagram?: { title?: string; mermaid: string };
}

/**
 * Strips [Page N] markers, repeated running headers/footers, and Table-of-Contents
 * dot-leader blocks before sending text to the LLM.
 */
export function cleanDocumentText(raw: string): string {
  if (!raw || typeof raw !== "string") return "";

  let text = raw.replace(/\r\n/g, "\n");

  // 1. Detect repeated running headers that immediately follow [Page N] markers
  const afterPageCounts = new Map<string, number>();
  const pageHeaderRe = /\[Page\s+\d+\]\s*([^\n]{8,120}?)(?=\s+(?:\d+(?:\.\d+)?\s+[A-Z]|Example\b|Contents\b|Figure\b|Table\b|Section\b|\n|$))/g;
  let m: RegExpExecArray | null;
  while ((m = pageHeaderRe.exec(text)) !== null) {
    const phrase = m[1].replace(/\s+/g, " ").trim();
    if (phrase.length >= 10 && phrase.length <= 100) {
      afterPageCounts.set(phrase, (afterPageCounts.get(phrase) ?? 0) + 1);
    }
  }
  const runningHeaders = Array.from(afterPageCounts.entries())
    .filter(([, count]) => count >= 2)
    .map(([phrase]) => phrase)
    .sort((a, b) => b.length - a.length);

  // Strip [Page N] + any repeated running header right after it
  for (const header of runningHeaders) {
    const esc = header.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`\\[Page\\s+\\d+\\]\\s*${esc}\\s*`, "g"), "\n\n");
    text = text.replace(new RegExp(`(?<=^|\\n)${esc}(?=\\s|$)`, "g"), "");
  }

  // Strip remaining [Page N] and "-- N of M --" markers
  text = text
    .replace(/\[Page\s+\d+\]\s*/gi, "\n")
    .replace(/--\s*\d+\s*of\s*\d+\s*--/gi, "\n")
    .replace(/\bPage\s+\d+\s+of\s+\d+\b/gi, "");

  // 2. Strip Table of Contents block (from "Contents" / "Table of Contents" through the last dot-leader entry)
  const tocStart = text.search(/\b(?:Table\s+of\s+)?Contents\b/i);
  if (tocStart !== -1 && tocStart < 2500) {
    // Find the last dot-leader page number (e.g. ". . . . 10" or "..... 10") within the first 4500 chars
    const windowStr = text.slice(tocStart, tocStart + 4500);
    const dotLeaderRe = /(?:\.\s*){4,}\d+\b/g;
    let lastEnd = -1;
    let dm: RegExpExecArray | null;
    while ((dm = dotLeaderRe.exec(windowStr)) !== null) {
      lastEnd = dm.index + dm[0].length;
    }
    if (lastEnd > 0) {
      text = (text.slice(0, tocStart) + "\n\n" + text.slice(tocStart + lastEnd)).trim();
    }
  }

  // Remove any stray dot-leader TOC lines that survived
  text = text.replace(/[^\n]{0,120}(?:\.\s*){5,}\d+\s*/g, " ");

  // 3. Normalize spaced-out PDF watermarks / callout labels
  text = text
    .replace(/\bD\s+E\s+F\s+I\s+N\s+I\s+T\s+I\s+O\s+N\b/g, "DEFINITION:")
    .replace(/\bK\s+E\s+Y\s+F\s+O\s+R\s+M\s+U\s+L\s+A\b/g, "KEY FORMULA:")
    .replace(/\bW\s+O\s+R\s+K\s+E\s+D\s+E\s+X\s+A\s+M\s+P\s+L\s+E\b/g, "WORKED EXAMPLE:")
    .replace(/\bE\s+X\s+A\s+M\s+T\s+I\s+P\b/g, "EXAM TIP:")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}

/**
 * Extracts the document's real title from Page 1 (before "Contents" or Section 1),
 * falling back to a cleaned filename only if no real title is present.
 */
export function extractDocumentTitle(rawText: string, fallbackFilename: string): string {
  const head = (rawText || "").slice(0, 700).replace(/\r\n/g, "\n");
  const beforeContents = head.split(/\b(?:Table\s+of\s+)?Contents\b|\n\s*1[\.\s]+[A-Z]/i)[0] ?? "";
  const stripped = beforeContents
    .replace(/\[Page\s+\d+\]\s*/gi, "")
    .replace(/--\s*\d+\s*of\s*\d+\s*--/gi, "")
    .trim();

  // If the first page repeats a short header + subtitle (e.g. "Electric Potential... Physics Notes Electric Potential due to..."),
  // prefer the main title phrase after "Physics Notes" / "Lecture Notes" / "Study Notes" if present
  const afterNotesLabel = stripped.match(/(?:Physics|Lecture|Study|Course|Class)\s+Notes\s+([A-Z][^\n]{10,110}?)(?:\s+Detailed\b|\s+By\b|\s+Author\b|\n|$)/i);
  if (afterNotesLabel?.[1]) {
    const candidate = afterNotesLabel[1].replace(/\s+/g, " ").trim();
    if (candidate.length >= 12 && candidate.length <= 110) return candidate;
  }

  // Otherwise take the first clean non-generic line on Page 1
  const firstLine = stripped
    .split(/\n/)
    .map(l => l.replace(/\s+/g, " ").trim())
    .find(l => l.length >= 10 && l.length <= 110 && !/^(page\s+\d+|table of contents|contents|chapter\s+\d+)$/i.test(l));
  if (firstLine) return firstLine;

  // Clean fallback filename (strip extension, underscores, and noisy suffixes like "notessss")
  return (
    fallbackFilename
      .replace(/\.[^/.]+$/, "")
      .replace(/[_-]+/g, " ")
      .replace(/\bnotes{2,}\b/gi, "")
      .replace(/\s{2,}/g, " ")
      .trim() || "Study Notes"
  );
}

export interface DocumentSectionSlice {
  heading: string;
  text: string;
}

/**
 * Splits cleaned document text along major numbered section boundaries (e.g. "1 Foundations...",
 * "2 Uniformly Charged Rod", "3 Uniformly Charged Ring", "4 Uniformly Charged Disk", "5 Summary",
 * "Worked Examples") so derivations are never chopped in half and repeated across chunks.
 */
export function splitIntoSemanticSegments(cleanedText: string, maxChunkChars = 5200): DocumentSectionSlice[] {
  const text = cleanedText.trim();
  if (!text) return [];

  // Match major top-level headings: e.g. "\n1 Foundations: what we are...", " 2 Uniformly Charged Rod", "3 Uniformly Charged Ring"
  // Require a standalone integer 1..15 (NOT 1.1) followed by a capitalized title and then a subsection (1.1) or body text
  const headingRe =
    /(?:^|\n\s*|\.\s+|\d\s+)(\d{1,2})\s+([A-Z][A-Za-z&,'’\-:]{2,}(?:\s+[A-Za-z&,'’\-:()]{2,}){0,8})(?=\s+\d+\.\d+\b|\s+[A-Z][a-z]|\n|$)/g;

  const hits: Array<{ index: number; num: number; heading: string }> = [];
  let expectedMin = 1;
  let m: RegExpExecArray | null;
  while ((m = headingRe.exec(text)) !== null) {
    const num = Number(m[1]);
    const title = m[2].replace(/\s+/g, " ").trim();
    // Must be monotonic section numbering (1, 2, 3, 4...) and not a physics quantity/unit like "2 kg" or "5 nC"
    if (
      num >= expectedMin &&
      num <= expectedMin + 2 &&
      num <= 15 &&
      title.length >= 6 &&
      !/^(?:kg|cm|mm|nm|m\/s|nC|uC|mC|V\b|N\b|J\b|C\b|Page\b|Figure\b|Table\b|Equation\b)/i.test(title)
    ) {
      // Find exact start of the number in the match
      const numOffset = m[0].indexOf(m[1]);
      hits.push({ index: m.index + Math.max(0, numOffset), num, heading: `${num}. ${title}` });
      expectedMin = num + 1;
    }
  }

  // Also check for an unnumbered "Worked Examples" or "Summary" section near the end if not captured
  const extraRe = /(?:^|\n|\.\s+)(Worked\s+Examples|Summary(?:\s+(?:Table|and\s+Comparison|of\s+Formulas))?|Comparison\s+Table)\b/gi;
  while ((m = extraRe.exec(text)) !== null) {
    const idx = m.index + m[0].indexOf(m[1]);
    if (!hits.some(h => Math.abs(h.index - idx) < 120)) {
      hits.push({ index: idx, num: 99, heading: m[1].trim() });
    }
  }

  hits.sort((a, b) => a.index - b.index);

  if (hits.length >= 2) {
    const slices: DocumentSectionSlice[] = [];
    for (let i = 0; i < hits.length; i++) {
      const start = i === 0 ? 0 : hits[i].index;
      const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
      const sliceText = text.slice(start, end).trim();
      if (sliceText.length < 60) continue;

      if (sliceText.length <= maxChunkChars) {
        slices.push({ heading: hits[i].heading, text: sliceText });
      } else {
        // Split oversized section cleanly on sentence boundaries
        let pos = 0;
        let part = 1;
        while (pos < sliceText.length) {
          let cut = Math.min(pos + maxChunkChars, sliceText.length);
          if (cut < sliceText.length) {
            const lastPeriod = sliceText.lastIndexOf(". ", cut);
            if (lastPeriod > pos + maxChunkChars * 0.5) cut = lastPeriod + 1;
          }
          const sub = sliceText.slice(pos, cut).trim();
          if (sub.length >= 60) {
            slices.push({
              heading: part === 1 ? hits[i].heading : `${hits[i].heading} (Part ${part})`,
              text: sub,
            });
            part++;
          }
          pos = cut;
        }
      }
    }
    if (slices.length > 0) return slices;
  }

  // Fallback for documents without numbered sections: sentence-boundary chunks
  const fallback: DocumentSectionSlice[] = [];
  let pos = 0;
  let part = 1;
  while (pos < text.length && fallback.length < 8) {
    let cut = Math.min(pos + maxChunkChars, text.length);
    if (cut < text.length) {
      const lastPeriod = text.lastIndexOf(". ", cut);
      if (lastPeriod > pos + maxChunkChars * 0.5) cut = lastPeriod + 1;
    }
    const sub = text.slice(pos, cut).trim();
    if (sub.length >= 80) {
      fallback.push({ heading: `Part ${part++}`, text: sub });
    }
    pos = cut;
  }
  return fallback;
}

const FILLER_PHRASE_RE =
  /^(?:fundamental concept detail\.?|detailed academic explanation\.?|key concept\.?|core academic principles and foundational mechanisms|summary of critical insights|primary terminology and baseline concepts|table of contents|contents)$/i;

const DOT_LEADER_RE = /(?:\.\s*){5,}\d+/;

/**
 * Returns true if a generated section is empty filler, a pasted TOC, or boilerplate.
 */
export function isFillerOrTocSection(sec: NoteSectionLike): boolean {
  const h = (sec.heading || "").trim();
  const e = (sec.explanation || "").trim();
  if (!h || /^(?:table of contents|contents|notes:\s*whole)$/i.test(h)) return true;
  if (DOT_LEADER_RE.test(h) || DOT_LEADER_RE.test(e)) return true;
  if (FILLER_PHRASE_RE.test(e)) return true;

  const realBullets = (sec.bullets || []).filter(b => {
    const t = b.trim();
    return t.length >= 12 && !FILLER_PHRASE_RE.test(t) && !DOT_LEADER_RE.test(t);
  });
  if (realBullets.length === 0) return true;
  if (e.length < 30 && realBullets.length < 2) return true;
  return false;
}

/**
 * Trims a string that was cut off mid-sentence (no ending punctuation) back to the last complete sentence.
 */
export function fixTruncatedSentence(value: string): string {
  const s = (value || "").trim();
  if (!s) return s;
  // Already ends cleanly with punctuation, closing math delimiter, parenthesis, or bracket
  if (/[.!?:)\]$"'”’`]$/.test(s)) return s;
  const lastEnd = Math.max(s.lastIndexOf(". "), s.lastIndexOf("? "), s.lastIndexOf("! "));
  if (lastEnd >= Math.floor(s.length * 0.45)) {
    return s.slice(0, lastEnd + 1).trim();
  }
  return `${s}.`;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "what", "how", "why",
  "section", "part", "derivation", "setup", "checks", "overview", "introduction", "notes", "of", "on", "in", "to", "a", "an",
]);

function headingTokens(heading: string): Set<string> {
  return new Set(
    heading
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(w => w.length >= 3 && !STOP_WORDS.has(w))
  );
}

/**
 * Merges duplicate sections (e.g. when two chunks both emit a "Uniformly Charged Rod" section)
 * while keeping unique bullets and diagrams.
 */
export function deduplicateSections<T extends NoteSectionLike>(sections: T[]): T[] {
  const merged: T[] = [];
  for (const sec of sections) {
    const cleanBullets = sec.bullets
      .map(b => fixTruncatedSentence(b))
      .filter(b => b.length >= 12 && !FILLER_PHRASE_RE.test(b) && !DOT_LEADER_RE.test(b));
    const cleanSec: T = {
      ...sec,
      explanation: fixTruncatedSentence(sec.explanation),
      bullets: cleanBullets,
    };
    if (isFillerOrTocSection(cleanSec)) continue;

    const tokens = headingTokens(cleanSec.heading);
    const existing = merged.find(m => {
      if (m.heading.toLowerCase() === cleanSec.heading.toLowerCase()) return true;
      const mTokens = headingTokens(m.heading);
      if (tokens.size === 0 || mTokens.size === 0) return false;
      let shared = 0;
      tokens.forEach(t => {
        if (mTokens.has(t)) shared++;
      });
      const jaccard = shared / (tokens.size + mTokens.size - shared);
      return jaccard >= 0.7;
    });

    if (!existing) {
      merged.push(cleanSec);
    } else {
      // Merge any genuinely new bullets into the existing section instead of duplicating the whole section
      for (const b of cleanSec.bullets) {
        const key = b.toLowerCase().slice(0, 60);
        if (existing.bullets.length < 10 && !existing.bullets.some(eb => eb.toLowerCase().slice(0, 60) === key)) {
          existing.bullets.push(b);
        }
      }
      if (!existing.diagram && cleanSec.diagram) {
        existing.diagram = cleanSec.diagram;
      }
    }
  }
  return merged;
}

/**
 * Checks whether every major source segment is represented in the generated sections.
 * Returns the slices whose key heading terms are missing from all generated sections.
 */
export function findMissingSegments(
  segments: DocumentSectionSlice[],
  sections: NoteSectionLike[]
): DocumentSectionSlice[] {
  if (segments.length <= 1) return [];
  const allOutputText = sections
    .map(s => `${s.heading} ${s.explanation} ${s.bullets.join(" ")}`)
    .join(" ")
    .toLowerCase();

  // Count token frequency across segment headings so shared prefixes ("Uniformly Charged") don't mask unique topics ("Disk")
  const tokenFreq = new Map<string, number>();
  const segTokens = segments.map(s => headingTokens(s.heading));
  for (const set of segTokens) {
    set.forEach(t => tokenFreq.set(t, (tokenFreq.get(t) ?? 0) + 1));
  }

  const missing: DocumentSectionSlice[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (/^Part\s+\d+$/i.test(seg.heading)) continue;
    const tokens = segTokens[i];
    if (tokens.size === 0) continue;

    // Prefer tokens unique to this heading (e.g. "disk", "ring", "rod"); fall back to all heading tokens
    const uniqueTokens = Array.from(tokens).filter(t => (tokenFreq.get(t) ?? 0) === 1);
    const checkList = uniqueTokens.length > 0 ? uniqueTokens : Array.from(tokens);
    const hits = checkList.filter(t => allOutputText.includes(t)).length;
    if (hits / checkList.length < 0.5) {
      missing.push(seg);
    }
  }
  return missing;
}
