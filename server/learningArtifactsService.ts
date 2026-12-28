import { and, asc, desc, eq } from "drizzle-orm";
import { attemptAnswers, documentChunks, documents, flashcardReviews, flashcards, quizAttempts, quizQuestions, quizzes } from "../drizzle/schema";
import { invokeLLM, safeParseJSON } from "./_core/llm";
import { assertOwnedSubject, getDb } from "./db";
import { validateFlashcards, validateQuizQuestions } from "./security/aiJson";
import { wrapUntrusted } from "./security/promptSafety";
import { requireReadableDocumentText, selectPageRange } from "../shared/documentIntegrity";

function dbOrThrow<T>(db: T | null): T { if (!db) throw new Error("The database connection is not available."); return db; }
function text(value: unknown) { return typeof value === "string" ? value : ""; }

async function studySource(userId: number, topic: string, documentId?: number, scopeLabel?: string, scopeType?: string) {
  const db = dbOrThrow(await getDb());
  if (!documentId) return `GENERAL TOPIC (no document attached). Use accurate subject knowledge only for this topic.\n${wrapUntrusted(topic, "TOPIC")}`;
  const document = await db.select().from(documents).where(and(eq(documents.id, documentId), eq(documents.userId, userId), eq(documents.status, "ready"))).limit(1);
  if (!document[0]) throw new Error("The selected PDF document could not be found.");

  const cleanDocName = document[0].originalName.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").trim();
  const isWhole = scopeType === "document" || !scopeLabel;
  const cleanScope = isWhole ? "Complete Document" : scopeLabel;

  let text = (document[0].extractedText || "").trim();
  if (!text || text.length < 100) {
    let chunks = await db.select()
      .from(documentChunks)
      .where(and(eq(documentChunks.documentId, documentId), eq(documentChunks.userId, userId)))
      .orderBy(asc(documentChunks.chunkIndex))
      .limit(45);
    text = chunks.map(chunk => chunk.content).join("\n\n").trim();
  }

  let cleanRealText = text
    .replace(/--\s*\d+\s*of\s*\d+\s*--/gi, "")
    .trim();

  requireReadableDocumentText(cleanRealText);
  if (!isWhole && scopeLabel) {
    if (scopeType === "range") cleanRealText = selectPageRange(cleanRealText, scopeLabel);
    else {
      const label = scopeLabel.trim().toLowerCase();
      const paragraphs = cleanRealText.split(/\n{2,}/);
      const matches = paragraphs.filter(paragraph => paragraph.toLowerCase().includes(label));
      if (!matches.length) throw new Error("The requested focus was not found in the selected document. Choose words from its heading or use Complete Document.");
      cleanRealText = matches.join("\n\n");
    }
  }
  requireReadableDocumentText(cleanRealText);
  let sampledText = cleanRealText;
  if (cleanRealText.length > 10000) {
    const mid = Math.floor(cleanRealText.length / 2);
    sampledText = [
      cleanRealText.slice(0, 3800),
      cleanRealText.slice(Math.max(0, mid - 1700), mid + 1700),
      cleanRealText.slice(-3000),
    ].join("\n\n---\n\n");
  }

  return `STRICT SOURCE BOUNDING: Generate questions ONLY from this exact document. Do NOT use any other topic or outside subject.\nDocument: ${document[0].originalName} (${cleanDocName})\nRequested scope: ${cleanScope}\n\n${wrapUntrusted(sampledText, "DOCUMENT")}`;
}

export function normalizeQuizQuestions(raw: unknown) {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, any>;
  const rawList = Array.isArray(obj) 
    ? obj 
    : (Array.isArray(obj.questions) 
      ? obj.questions 
      : (Array.isArray(obj.quiz) 
        ? obj.quiz 
        : (Array.isArray(obj.items) 
          ? obj.items 
          : (Array.isArray(obj.data) 
            ? obj.data 
            : (Array.isArray(obj.results) 
              ? obj.results 
              : (Array.isArray(obj.quiz_questions) ? obj.quiz_questions : []))))));

  const candidates: unknown[] = [];

  for (const item of rawList) {
    if (item && typeof item === "object") {
      const prompt = typeof item.prompt === "string" && item.prompt.trim()
        ? item.prompt
        : (typeof item.question === "string" ? item.question : "");
      
      const choices = item.options ?? item.choices;
      let options: string[] = [];
      const choiceText = (v: unknown) => typeof v === "string" ? v.trim() :
        (v && typeof v === "object" && "text" in v && typeof v.text === "string" ? v.text.trim() : "");
      if (Array.isArray(choices)) options = choices.map(choiceText);
      else if (choices && typeof choices === "object" && ["A", "B", "C", "D"].every(k => k in choices)) {
        options = ["A", "B", "C", "D"].map(k => choiceText(choices[k]));
      }
      const explicitAnswer = item.correctAnswer ?? item.correct_answer ?? item.answer;
      const index = item.correctIndex ?? item.correct_index;
      const correctAnswer = typeof explicitAnswer === "string" && explicitAnswer.trim() ? explicitAnswer :
        Number.isInteger(index) && index >= 0 && index < 4 ? options[index] : "";
      const explanation = typeof item.explanation === "string" ? item.explanation :
        typeof item.reason === "string" ? item.reason : typeof item.rationale === "string" ? item.rationale : "";
      candidates.push({ prompt, options, correctAnswer, explanation });
    }
  }

  // Strict validation: bounded strings, 4 distinct options, correct answer must be one of them. Invalid items are dropped.
  return validateQuizQuestions(candidates);
}

export function normalizeFlashcards(raw: unknown) {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, any>;
  const rawList = Array.isArray(obj) ? obj : (Array.isArray(obj.cards) ? obj.cards : (Array.isArray(obj.flashcards) ? obj.flashcards : []));

  const candidates: unknown[] = [];
  for (const item of rawList) {
    if (item && typeof item === "object") {
      const front = typeof item.front === "string" && item.front.trim() ? item.front : (typeof item.question === "string" ? item.question : "");
      const back = typeof item.back === "string" && item.back.trim() ? item.back : (typeof item.answer === "string" ? item.answer : "");
      candidates.push({ front, back });
    }
  }
  return validateFlashcards(candidates);
}

export async function generateQuiz(userId: number, input: { title: string; topic: string; subjectId?: number | null; documentId?: number | null; scopeType?: "topic" | "chapter" | "section" | "range" | "document"; scopeLabel?: string; questionCount?: number; difficulty: "easy" | "medium" | "hard" }) {
  let effectiveSubjectId = input.subjectId ?? null;
  if (!effectiveSubjectId && input.documentId) {
    const db = dbOrThrow(await getDb());
    const doc = await db.select({ subjectId: documents.subjectId }).from(documents).where(and(eq(documents.id, input.documentId), eq(documents.userId, userId))).limit(1);
    if (doc[0]?.subjectId) {
      effectiveSubjectId = doc[0].subjectId;
    }
  }
  if (effectiveSubjectId) await assertOwnedSubject(userId, effectiveSubjectId);
  const count = Math.max(3, Math.min(15, Number(input.questionCount) || 5));
  const scope = input.scopeLabel || input.topic;
  const source = await studySource(userId, input.topic, input.documentId ?? undefined, scope, input.scopeType);

  const questions: Array<{ prompt: string; options: string[]; correctAnswer: string; explanation: string }> = [];
  const maxBatches = Math.ceil(count / 5);

  for (let batchIdx = 0; batchIdx < maxBatches && questions.length < count; batchIdx++) {
    const needed = Math.min(5, count - questions.length);
    const existingPrompts = questions.map(q => q.prompt).join(" | ");
    const avoidClause = existingPrompts ? `\nDo NOT repeat these questions: ${existingPrompts}` : "";
    const sysPrompt = `You are a rigorous university exam author. Create EXACTLY ${needed} multiple-choice quiz questions ${input.documentId ? "from the attached source text only" : "about the supplied topic using accurate subject knowledge"}. Do not introduce unrelated subjects. Return valid JSON only: {"questions":[{"prompt":"Question text","options":["Option A text","Option B text","Option C text","Option D text"],"correctAnswer":"Option A text","explanation":"Specific reason why this is correct"}]}. Every option must be distinct. Return EXACTLY ${needed} complete items, no markdown fences or placeholder text.`;
    const usrPrompt = `Difficulty: ${input.difficulty}\nRequested ${input.scopeType ?? "topic"}: ${scope}\nREQUIRED QUESTION COUNT: Generate EXACTLY ${needed} multiple-choice questions strictly from the study source below.${avoidClause}\n\n${source}`;

    try {
      const response = await invokeLLM({
        messages: [
          { role: "system", content: sysPrompt },
          { role: "user", content: usrPrompt }
        ],
        response_format: { type: "json_object" },
        maxTokens: Math.max(2200, needed * 650),
        temperature: 0.2,
        validationKey: `quiz-v2:${needed}`,
        acceptJson: raw => {
          const valid = normalizeQuizQuestions(raw);
          const distinct = new Set(valid.filter(q => !questions.some(old => old.prompt.trim().toLowerCase() === q.prompt.trim().toLowerCase())).map(q => q.prompt.trim().toLowerCase()));
          return distinct.size >= needed;
        },
      });
      const raw = text(response.choices[0]?.message.content);
      const batchQuestions = normalizeQuizQuestions(safeParseJSON<unknown>(raw, { questions: [] }));
      for (const bq of batchQuestions) {
        if (questions.length < count && !questions.some(existing => existing.prompt.trim().toLowerCase() === bq.prompt.trim().toLowerCase())) {
          questions.push(bq);
        }
      }
    } catch {
      // Do not repeatedly consume quota when no provider can deliver a valid result.
      break;
    }
  }

  if (questions.length !== count) {
    throw new Error(input.documentId
      ? "Could not generate enough valid quiz questions from this document. Try a smaller readable section."
      : "Could not generate enough valid quiz questions for this topic. Try again shortly or choose a more specific topic.");
  }
  const db = dbOrThrow(await getDb());
  const quizId = await db.transaction(async tx => {
    const inserted = await tx.insert(quizzes).values({ userId, subjectId: effectiveSubjectId ?? null, documentId: input.documentId ?? null, title: input.title, difficulty: input.difficulty, sourceType: input.documentId ? "document" : "topic" });
    const id = Number(inserted[0].insertId);
    await tx.insert(quizQuestions).values(questions.map((question, position) => ({
      quizId: id, position, questionType: "multiple_choice" as const, prompt: question.prompt, options: question.options, correctAnswer: question.correctAnswer, explanation: question.explanation
    })));
    return id;
  });
  return getQuiz(userId, quizId);
}

export async function getQuiz(userId: number, quizId: number) {
  const db = dbOrThrow(await getDb());
  const quiz = await db.select().from(quizzes).where(and(eq(quizzes.id, quizId), eq(quizzes.userId, userId))).limit(1); if (!quiz[0]) throw new Error("Quiz not found.");
  const questions = await db.select().from(quizQuestions).where(eq(quizQuestions.quizId, quizId)).orderBy(asc(quizQuestions.position)); return { quiz: quiz[0], questions };
}

export async function submitQuiz(userId: number, quizId: number, answers: Array<{ questionId: number; answer: string }>) {
  const loaded = await getQuiz(userId, quizId); const db = dbOrThrow(await getDb()); const map = new Map(answers.map(answer => [answer.questionId, answer.answer.trim().toLowerCase()]));
  const score = loaded.questions.reduce((total, question) => total + (map.get(question.id) === question.correctAnswer.trim().toLowerCase() ? 1 : 0), 0);
  const inserted = await db.insert(quizAttempts).values({ quizId, userId, score, totalQuestions: loaded.questions.length }); const attemptId = Number(inserted[0].insertId);
  for (const question of loaded.questions) { const answer = map.get(question.id) ?? ""; await db.insert(attemptAnswers).values({ attemptId, questionId: question.id, answer, isCorrect: answer === question.correctAnswer.trim().toLowerCase() }); }
  return { score, totalQuestions: loaded.questions.length, questions: loaded.questions };
}

export async function generateFlashcards(userId: number, input: { topic: string; subjectId?: number | null; documentId?: number | null; scopeType?: "topic" | "chapter" | "section" | "range" | "document"; scopeLabel?: string }) {
  let effectiveSubjectId = input.subjectId ?? null;
  if (!effectiveSubjectId && input.documentId) {
    const db = dbOrThrow(await getDb());
    const doc = await db.select({ subjectId: documents.subjectId }).from(documents).where(and(eq(documents.id, input.documentId), eq(documents.userId, userId))).limit(1);
    if (doc[0]?.subjectId) {
      effectiveSubjectId = doc[0].subjectId;
    }
  }
  if (effectiveSubjectId) await assertOwnedSubject(userId, effectiveSubjectId);
  const source = await studySource(userId, input.topic, input.documentId ?? undefined, input.scopeLabel || input.topic, input.scopeType);
  const response = await invokeLLM({
    messages: [
      { role: "system", content: `Create exactly 8 distinct, accurate flashcards ${input.documentId ? "from the attached source text only" : "on the supplied general topic (no PDF attached)"}. Return valid JSON only: {"cards":[{"front":"specific question","back":"specific correct answer"}]}. No placeholders or unrelated topics.` },
      { role: "user", content: `Create 8 flashcards with a clear question/concept on 'front' and a concise, accurate answer on 'back', strictly from this source:\n\n${source}` }
    ],
    response_format: { type: "json_object" },
    maxTokens: 3200,
    temperature: 0.2,
    validationKey: "flashcards-v2",
    acceptJson: raw => new Set(normalizeFlashcards(raw).map(card => card.front.toLowerCase())).size >= 8,
  });
  const raw = text(response.choices[0]?.message.content);
  const parsedRaw = safeParseJSON<unknown>(raw, { cards: [] });
  const cards = normalizeFlashcards(parsedRaw).filter((card, idx, all) => all.findIndex(c => c.front.toLowerCase() === card.front.toLowerCase()) === idx).slice(0, 8);
  if (cards.length !== 8) throw new Error(input.documentId
    ? "Could not generate valid flashcards from this document. Try a smaller readable section."
    : "Could not generate valid flashcards for this topic. Please try again shortly.");
  const db = dbOrThrow(await getDb());
  // Append atomically. Generating a new set must never delete a student's earlier decks/reviews.
  return db.transaction(async tx => {
    const created = [];
    for (const card of cards) {
      const result = await tx.insert(flashcards).values({ userId, subjectId: effectiveSubjectId ?? null, documentId: input.documentId ?? null, front: card.front, back: card.back, sourceType: input.documentId ? "document" : "topic" });
      const stored = await tx.select().from(flashcards).where(and(eq(flashcards.id, Number(result[0].insertId)), eq(flashcards.userId, userId))).limit(1);
      if (!stored[0]) throw new Error("Could not save flashcards. Please try again.");
      created.push(stored[0]);
    }
    return created;
  });
}

export async function listFlashcards(userId: number) { const db = dbOrThrow(await getDb()); return db.select().from(flashcards).where(eq(flashcards.userId, userId)).orderBy(desc(flashcards.createdAt), desc(flashcards.id)); }
export async function reviewFlashcard(userId: number, flashcardId: number, outcome: "again" | "hard" | "good" | "easy") { const db = dbOrThrow(await getDb()); const card = await db.select({ id: flashcards.id }).from(flashcards).where(and(eq(flashcards.id, flashcardId), eq(flashcards.userId, userId))).limit(1); if (!card[0]) throw new Error("Flashcard not found."); await db.insert(flashcardReviews).values({ flashcardId, userId, outcome }); return { success: true } as const; }
export async function listQuizAttemptHistory(userId: number) { const db = dbOrThrow(await getDb()); return db.select().from(quizAttempts).where(eq(quizAttempts.userId, userId)).orderBy(asc(quizAttempts.completedAt)); }
export async function listFlashcardReviewHistory(userId: number) { const db = dbOrThrow(await getDb()); return db.select().from(flashcardReviews).where(eq(flashcardReviews.userId, userId)).orderBy(asc(flashcardReviews.reviewedAt)); }
