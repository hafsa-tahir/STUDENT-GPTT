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
  subheadings: string[];
  text: string;
}

/** Extracts numbered subheadings (e.g. "1.3 Equipotential surfaces", "4.1 Strategy: build the disk from rings") inside a segment. */
export function extractSubheadings(segmentText: string): string[] {
  const subs: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|\n\s*|\.\s+|\s)(\d{1,2}\.\d{1,2})\s+([A-Z][A-Za-z0-9&,'’\-:()?\s]{3,70}?)(?=\s+(?:A\s|An\s|The\s|In\s|For\s|We\s|By\s|When\s|Because\s|Suppose\s|Consider\s|Let\s|Every\s|Each\s|If\s|To\s|Since\s|Note\s|Figure\s|Table\s|Example\s|\d+\.\d+)|\.\s|\n|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segmentText)) !== null) {
    const num = m[1];
    const title = m[2].replace(/\s+/g, " ").trim().replace(/[.:]+$/, "");
    if (title.length >= 3 && !seen.has(num)) {
      seen.add(num);
      subs.push(`${num} ${title}`);
    }
  }
  return subs;
}

/**
 * Splits cleaned document text along major numbered section boundaries (e.g. "1 Foundations...",
 * "2 Uniformly Charged Rod", "3 Uniformly Charged Ring", "4 Uniformly Charged Disk", "5 Summary",
 * "Worked Examples") so derivations are never chopped in half and repeated across chunks.
 */
export function splitIntoSemanticSegments(cleanedText: string, maxChunkChars = 5200): DocumentSectionSlice[] {
  const text = cleanedText.trim();
  if (!text) return [];

  // Match major top-level headings: e.g. "\n1 Foundations: what we are actually computing", "2 Uniformly Charged Rod", "4 Uniformly Charged Disk"
  // Stop cleanly before a subsection number (1.1), newline, or sentence start
  const headingRe =
    /(?:^|\n\s*|\.\s+|\d\s+)(\d{1,2})\s+([A-Z][A-Za-z&,'’\-:]{2,}(?:\s+[A-Za-z&,'’\-:()]{2,}){0,9})(?=\s+\d+\.\d+\b|\n|$)/g;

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

  // Also check for general textbook/slide headings: Chapter/Unit/Module/Lecture/Part/Topic N, Markdown # headers, or Worked Examples / Summary
  const extraRe =
    /(?:^|\n\s*|\.\s+)(?:(?:Chapter|Unit|Module|Lecture|Part|Topic|Section)\s+\d+(?:\s*[:.\-–]\s*[A-Z][^\n]{2,80})?|Worked\s+Examples|Summary(?:\s+(?:Table|and\s+Comparison|of\s+Formulas))?|Comparison\s+Table|#{1,2}\s+[A-Z][^\n]{3,80})\b/gi;
  while ((m = extraRe.exec(text)) !== null) {
    const label = m[0].replace(/^[\n\s.#]+/, "").replace(/\s+/g, " ").trim();
    const idx = m.index + m[0].search(/[A-Za-z#]/);
    if (label.length >= 5 && !hits.some(h => Math.abs(h.index - idx) < 120)) {
      hits.push({ index: idx, num: 99, heading: label.slice(0, 90) });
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
        slices.push({ heading: hits[i].heading, subheadings: extractSubheadings(sliceText), text: sliceText });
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
              subheadings: extractSubheadings(sub),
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
      fallback.push({ heading: `Part ${part++}`, subheadings: extractSubheadings(sub), text: sub });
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

// ---------------------------------------------------------------------------
// Safe, zero-dependency numeric LaTeX verifier (no eval / no Function).
// Catches arithmetic mismatches in worked examples (e.g. swapped numerator &
// denominator giving 38 V instead of the stated 212 V).
// ---------------------------------------------------------------------------

function replaceBalancedCommand(input: string, cmd: string, replacer: (args: string[]) => string, argCount: number): string {
  let s = input;
  let guard = 0;
  while (guard++ < 30) {
    const idx = s.indexOf(cmd);
    if (idx === -1) break;
    let pos = idx + cmd.length;
    const args: string[] = [];
    let ok = true;
    for (let a = 0; a < argCount; a++) {
      while (pos < s.length && s[pos] === " ") pos++;
      if (s[pos] !== "{") { ok = false; break; }
      let depth = 0;
      const start = pos + 1;
      while (pos < s.length) {
        if (s[pos] === "{") depth++;
        else if (s[pos] === "}") {
          depth--;
          if (depth === 0) { args.push(s.slice(start, pos)); pos++; break; }
        }
        pos++;
      }
      if (depth !== 0) { ok = false; break; }
    }
    if (!ok) break;
    s = s.slice(0, idx) + replacer(args) + s.slice(pos);
  }
  return s;
}

/**
 * Evaluates a purely numeric LaTeX arithmetic expression (numbers, +, -, *, /, ^, (), \frac, \sqrt, \times, \pi, \ln).
 * Returns null if the expression contains symbolic variables or cannot be safely parsed.
 */
export function evaluateNumericLatex(rawExpr: string): number | null {
  let s = (rawExpr || "").trim();
  if (!s || s.length > 300) return null;

  // Strip units in \text{...} / \mathrm{...} and LaTeX spacing/sizing commands
  s = replaceBalancedCommand(s, "\\text", () => "", 1);
  s = replaceBalancedCommand(s, "\\mathrm", () => "", 1);
  s = s.replace(/\\(?:left|right|bigl|bigr|Bigl|Bigr|biggl|biggr|bigg|Bigg|big|Big|displaystyle|,|;|!|quad|qquad|~)\b/g, "");
  s = s.replace(/\\(?:,|;|!)/g, "");

  // Convert \dfrac / \tfrac / \frac{a}{b} -> ((a)/(b)) and \sqrt{a} -> sqrt(a)
  s = replaceBalancedCommand(s, "\\dfrac", ([a, b]) => `((${a})/(${b}))`, 2);
  s = replaceBalancedCommand(s, "\\tfrac", ([a, b]) => `((${a})/(${b}))`, 2);
  s = replaceBalancedCommand(s, "\\frac", ([a, b]) => `((${a})/(${b}))`, 2);
  s = replaceBalancedCommand(s, "\\sqrt", ([a]) => `sqrt(${a})`, 1);

  // Replace standard operators & constants
  s = s
    .replace(/\\times|\\cdot|×|·/g, "*")
    .replace(/−|–/g, "-")
    .replace(/\\pi\b|π/g, `(${Math.PI})`)
    .replace(/\\ln\b/g, "ln")
    .replace(/\{/g, "(")
    .replace(/\}/g, ")")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s+/g, "");

  // Reject anything that still has unknown letters (symbolic variables like k, Q, L, R, z)
  const strippedFuncs = s.replace(/sqrt|ln/g, "");
  if (/[a-zA-Z\\]/.test(strippedFuncs)) return null;

  // Tokenize
  type Tok = { t: "num"; v: number } | { t: "fn"; v: "sqrt" | "ln" } | { t: "op"; v: string };
  const tokens: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (s.startsWith("sqrt", i)) { tokens.push({ t: "fn", v: "sqrt" }); i += 4; continue; }
    if (s.startsWith("ln", i)) { tokens.push({ t: "fn", v: "ln" }); i += 2; continue; }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j++;
      const num = Number(s.slice(i, j));
      if (!Number.isFinite(num)) return null;
      tokens.push({ t: "num", v: num });
      i = j;
      continue;
    }
    if ("+-*/^()".includes(ch)) {
      tokens.push({ t: "op", v: ch });
      i++;
      continue;
    }
    return null;
  }

  // Insert implicit multiplication: 2(3) -> 2*(3), )( -> )*(, )2 -> )*2, 2sqrt -> 2*sqrt
  const expanded: Tok[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const cur = tokens[k];
    const prev = expanded[expanded.length - 1];
    if (
      prev &&
      ((prev.t === "num" && (cur.t === "fn" || (cur.t === "op" && cur.v === "("))) ||
        (prev.t === "op" && prev.v === ")" && (cur.t === "num" || cur.t === "fn" || (cur.t === "op" && cur.v === "("))))
    ) {
      expanded.push({ t: "op", v: "*" });
    }
    expanded.push(cur);
  }

  // Recursive descent parser: expr -> term -> power -> unary -> primary
  let p = 0;
  const peek = () => expanded[p];
  const consume = () => expanded[p++];

  const parseExpr = (): number => {
    let left = parseTerm();
    while (peek()?.t === "op" && (peek()!.v === "+" || peek()!.v === "-")) {
      const op = consume().v;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };
  const parseTerm = (): number => {
    let left = parsePower();
    while (peek()?.t === "op" && (peek()!.v === "*" || peek()!.v === "/")) {
      const op = consume().v;
      const right = parsePower();
      left = op === "*" ? left * right : left / right;
    }
    return left;
  };
  const parsePower = (): number => {
    const base = parseUnary();
    if (peek()?.t === "op" && peek()!.v === "^") {
      consume();
      const exp = parsePower();
      return Math.pow(base, exp);
    }
    return base;
  };
  const parseUnary = (): number => {
    if (peek()?.t === "op" && peek()!.v === "-") { consume(); return -parseUnary(); }
    if (peek()?.t === "op" && peek()!.v === "+") { consume(); return parseUnary(); }
    return parsePrimary();
  };
  const parsePrimary = (): number => {
    const tok = peek();
    if (!tok) return NaN;
    if (tok.t === "num") { consume(); return tok.v; }
    if (tok.t === "fn") {
      consume();
      const arg = parsePrimary();
      return tok.v === "sqrt" ? Math.sqrt(arg) : Math.log(arg);
    }
    if (tok.t === "op" && tok.v === "(") {
      consume();
      const val = parseExpr();
      if (peek()?.t !== "op" || peek()!.v !== ")") return NaN;
      consume();
      return val;
    }
    return NaN;
  };

  try {
    const val = parseExpr();
    if (p !== expanded.length || !Number.isFinite(val)) return null;
    return val;
  } catch {
    return null;
  }
}

export interface NumericMismatch {
  sectionIndex: number;
  bulletIndex: number;
  bullet: string;
  expr: string;
  computed: number;
  stated: number;
}

/**
 * Scans generated notes for numerical substitutions inside math spans (e.g. `= <expr> \approx <num>`)
 * and reports any equation whose evaluated value disagrees with the stated answer by > 8%.
 */
export function findNumericMismatches(sections: NoteSectionLike[]): NumericMismatch[] {
  const mismatches: NumericMismatch[] = [];
  const mathRe = /\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)|\$(?!\s)((?:\\.|[^\$\n\\])+?)(?<!\s)\$/g;

  for (let si = 0; si < sections.length; si++) {
    const bullets = sections[si].bullets || [];
    for (let bi = 0; bi < bullets.length; bi++) {
      const bullet = bullets[bi];
      let mm: RegExpExecArray | null;
      mathRe.lastIndex = 0;
      while ((mm = mathRe.exec(bullet)) !== null) {
        const formula = (mm[1] ?? mm[2] ?? mm[3] ?? mm[4] ?? "").trim();
        // Split chained equalities: e.g. "V = formula = 2(8.99e9)... \approx 212 V"
        const parts = formula.split(/(?:\\approx|≈|=)/).map(p => p.trim()).filter(Boolean);
        if (parts.length < 2) continue;

        for (let k = 0; k < parts.length - 1; k++) {
          const lhs = parts[k];
          const rhs = parts[k + 1];
          // Only check when LHS actually has an arithmetic operation (not a plain number) and RHS is a plain number (+ optional unit)
          if (!/[+\-*/^]|\\frac|\\dfrac|\\times|\\sqrt|\\ln/.test(lhs)) continue;
          const rhsMatch = rhs.match(/^(-?\d+(?:\.\d+)?(?:\s*(?:\\times|×)\s*10\^\{?-?\d+\}?)?)(?:\s*(?:\\,|\\;|~|\s)*(?:\\text\{[^}]*\}|[A-Za-z°/%·²³-]+))?$/);
          if (!rhsMatch) continue;

          const computed = evaluateNumericLatex(lhs);
          const stated = evaluateNumericLatex(rhsMatch[1]);
          if (computed === null || stated === null || stated === 0) continue;

          const relErr = Math.abs(computed - stated) / Math.abs(stated);
          if (relErr > 0.08) {
            mismatches.push({ sectionIndex: si, bulletIndex: bi, bullet, expr: lhs, computed, stated });
            break;
          }
        }
      }
    }
  }
  return mismatches;
}
