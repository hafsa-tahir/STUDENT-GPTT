import { z } from "zod";
import { randomInt } from "node:crypto";

/**
 * Strict handling of AI-produced JSON (OWASP LLM02 / insecure output handling).
 * 1. sanitizeAiJson: bounds size/depth/breadth and removes prototype-pollution keys from ANY parsed model output.
 * 2. Zod schemas below validate the shapes that are persisted or shown to students; invalid items are dropped, not stored.
 */

export const AI_JSON_LIMITS = { maxChars: 400_000, maxDepth: 12, maxKeys: 200, maxArray: 500, maxString: 20_000 } as const;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class AiJsonError extends Error {}

export function sanitizeAiJson(value: unknown, depth = 0): unknown {
  if (depth > AI_JSON_LIMITS.maxDepth) throw new AiJsonError("AI JSON is nested too deeply.");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") return value.length > AI_JSON_LIMITS.maxString ? value.slice(0, AI_JSON_LIMITS.maxString) : value;
  if (Array.isArray(value)) return value.slice(0, AI_JSON_LIMITS.maxArray).map(v => sanitizeAiJson(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    let count = 0;
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (++count > AI_JSON_LIMITS.maxKeys) break;
      out[key.slice(0, 200)] = sanitizeAiJson(v, depth + 1);
    }
    return { ...out }; // plain object with the normal prototype, but only the vetted keys
  }
  return undefined; // functions, symbols, bigint, undefined
}

const trimmed = (min: number, max: number) => z.string().transform(s => s.trim()).pipe(z.string().min(min).max(max));

export const quizQuestionSchema = z.object({
  prompt: trimmed(5, 1200),
  options: z.array(trimmed(1, 500)).min(4).transform(a => a.slice(0, 4)).refine(a => new Set(a.map(o => o.toLowerCase())).size === 4, "options must be distinct"),
  correctAnswer: trimmed(1, 500),
  explanation: trimmed(1, 3000),
}).refine(q => resolveCorrectOption(q.options, q.correctAnswer) !== null, { message: "correctAnswer must be one of the options" })
  .transform(q => ({ ...q, correctAnswer: resolveCorrectOption(q.options, q.correctAnswer) as string }));

/** Maps the model's answer to one of the options: exact text, case-insensitive text, or a letter A-D / "A)" / "Option B". */
export function resolveCorrectOption(options: string[], answer: string): string | null {
  const a = answer.trim();
  const exact = options.find(o => o === a) ?? options.find(o => o.trim().toLowerCase() === a.toLowerCase());
  if (exact) return exact;
  const letter = /^(?:option\s*)?\(?([A-D])\)?[.):]?$/i.exec(a);
  if (letter) return options[letter[1].toUpperCase().charCodeAt(0) - 65] ?? null;
  return null;
}

export const flashcardSchema = z.object({ front: trimmed(2, 1500), back: trimmed(1, 4000) });

export function validateQuizQuestions(items: unknown[]) {
  const valid: z.infer<typeof quizQuestionSchema>[] = [];
  for (const item of items) {
    const parsed = quizQuestionSchema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  return valid;
}

export function validateFlashcards(items: unknown[]) {
  const valid: z.infer<typeof flashcardSchema>[] = [];
  for (const item of items) {
    const parsed = flashcardSchema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  return valid;
}


/** Balance answer positions in new quizzes without changing any option or answer text. */
export function balanceQuizOptions<T extends { options: string[]; correctAnswer: string; explanation: string; prompt: string }>(questions: readonly T[]): T[] {
  function shuffle<TValue>(items: readonly TValue[]): TValue[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }
  let positions: number[] = [];
  return questions.map(question => {
    // Legacy/model-generated references to option order must not have their meaning changed.
    if (question.options.length !== 4 || !question.options.includes(question.correctAnswer) ||
        /(?:all|none|both|either) (?:of )?(?:the )?(?:above|below)|(?:option|choice|answer)\s*[A-D]\b|\b[A-D]\s*(?:and|or)\s*[A-D]\b/i.test([question.prompt, question.explanation, ...question.options].join(" "))) {
      return question;
    }
    if (!positions.length) positions = shuffle([0, 1, 2, 3]);
    const options = shuffle(question.options.filter(option => option !== question.correctAnswer));
    options.splice(positions.pop()!, 0, question.correctAnswer);
    return { ...question, options };
  });
}
