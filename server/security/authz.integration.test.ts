import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyDrizzleMigrations, resolveTestDatabase, testConnectionOptions } from "./testDatabase";

/**
 * Cross-user (IDOR / BOLA) integration tests with two isolated test users.
 *
 * REQUIRES a dedicated MySQL/TiDB TEST database (schema already migrated):
 *   TEST_DATABASE_URL=mysql://user:pass@host:4000/studentgpt_test pnpm vitest run server/security/authz.integration.test.ts
 *
 * Safety: refuses to run unless the database name contains "test". Creates two throw-away users and
 * deletes them (cascade) afterwards. The LLM is mocked and must never be invoked for unauthorized access.
 * Skipped (not failed) when TEST_DATABASE_URL is not set - see SECURITY_TEST_REPORT.md.
 */

// Same safety gate as rateLimit.db.test.ts (name ends with _test, explicit confirm, differs from DATABASE_URL).
const testDb = resolveTestDatabase();
const testDbUrl = testDb.url;
const enabled = testDb.enabled;

vi.mock("../_core/llm", async importOriginal => {
  const actual = await importOriginal<typeof import("../_core/llm")>();
  return { ...actual, invokeLLM: vi.fn(async () => { throw new Error("LLM_MUST_NOT_BE_CALLED_FOR_UNAUTHORIZED_ACCESS"); }) };
});

describe.skipIf(!enabled)("cross-user access is rejected (two isolated users)", () => {
  let dbm: typeof import("../db");
  let docs: typeof import("../documentService");
  let notes: typeof import("../notesService");
  let chat: typeof import("../chatService");
  let learn: typeof import("../learningArtifactsService");
  let research: typeof import("../researchService");
  let store: typeof import("../storage");
  let schema: typeof import("../../drizzle/schema");
  let drizzleOps: typeof import("drizzle-orm");

  let A: number;
  let B: number;
  const a: Record<string, number> = {};
  let bSubjectId = 0;
  let bConversationId = 0;
  let aDocKey = "";

  beforeAll(async () => {
    // Make sure the schema exists (empty test database): apply the committed migrations only when the core table is missing.
    const conn = await mysql.createConnection(testConnectionOptions(testDbUrl!));
    try {
      const [tables] = (await conn.query("SHOW TABLES LIKE 'users'")) as [unknown[], unknown];
      if (tables.length === 0) await applyDrizzleMigrations(async sql => conn.query(sql));
    } finally { await conn.end(); }
    process.env.DATABASE_URL = testDbUrl!;
    process.env.NODE_ENV = "test";
    dbm = await import("../db");
    docs = await import("../documentService");
    notes = await import("../notesService");
    chat = await import("../chatService");
    learn = await import("../learningArtifactsService");
    research = await import("../researchService");
    store = await import("../storage");
    schema = await import("../../drizzle/schema");
    drizzleOps = await import("drizzle-orm");

    const suffix = Math.random().toString(36).slice(2, 10);
    await dbm.upsertUser({ openId: `supabase:authz-test-a-${suffix}`, name: "Test A", email: `a-${suffix}@example.test`, loginMethod: "supabase" });
    await dbm.upsertUser({ openId: `supabase:authz-test-b-${suffix}`, name: "Test B", email: `b-${suffix}@example.test`, loginMethod: "supabase" });
    A = (await dbm.getUserByOpenId(`supabase:authz-test-a-${suffix}`))!.id;
    B = (await dbm.getUserByOpenId(`supabase:authz-test-b-${suffix}`))!.id;

    // ---- Student A's resources ----
    const subject = await dbm.createSubject(A, { name: "A subject", color: "#4f46e5" });
    a.subject = subject.id;
    a.course = (await dbm.createCourse(A, { subjectId: a.subject, name: "A course" })).id;
    a.topic = (await dbm.createTopic(A, { subjectId: a.subject, name: "A topic" })).id;
    a.plan = (await dbm.createStudyPlan(A, { subjectId: a.subject, title: "A plan" })).id;
    a.planItem = (await dbm.createStudyPlanItem(A, { planId: a.plan, title: "A item", estimatedMinutes: 30 })).id;
    a.session = (await dbm.createStudySession(A, { subjectId: a.subject, startedAt: new Date(), minutesStudied: 5 })).id;
    bSubjectId = (await dbm.createSubject(B, { name: "B subject", color: "#4f46e5" })).id;
    bConversationId = (await chat.createChatConversation(B, { learningMode: "teach" })).id;

    const db = (await dbm.getDb())!;
    aDocKey = `private/student-documents/${A}/authz-test-${suffix}.pdf`;
    const doc = await db.insert(schema.documents).values({ userId: A, subjectId: a.subject, storageKey: aDocKey, originalName: "a.pdf", mimeType: "application/pdf", byteSize: 10, status: "ready", extractedText: "A private text" });
    a.doc = Number(doc[0].insertId);
    const note = await db.insert(schema.studyNotes).values({ userId: A, subjectId: a.subject, documentId: a.doc, title: "A note", scopeType: "document", scopeLabel: "all", content: { overview: "x" } });
    a.note = Number(note[0].insertId);
    const guide = await db.insert(schema.revisionGuides).values({ userId: A, documentId: a.doc, title: "A guide", scopeLabel: "all", content: { x: 1 } });
    a.guide = Number(guide[0].insertId);
    a.conversation = (await chat.createChatConversation(A, { learningMode: "teach", subjectId: a.subject })).id;
    const quiz = await db.insert(schema.quizzes).values({ userId: A, title: "A quiz", sourceType: "topic", difficulty: "easy" });
    a.quiz = Number(quiz[0].insertId);
    await db.insert(schema.quizQuestions).values({ quizId: a.quiz, position: 1, questionType: "short_answer", prompt: "q", correctAnswer: "a", explanation: "e" });
    const card = await db.insert(schema.flashcards).values({ userId: A, front: "f", back: "b", sourceType: "topic" });
    a.card = Number(card[0].insertId);
    a.brief = (await research.createResearchBrief(A, { title: "A research", researchQuestion: "What is the private question of A?", subjectId: a.subject })).brief.id;
    const exp = await db.insert(schema.researchExports).values({ userId: A, researchBriefId: a.brief, fileName: "a.md", storageKey: `users/${A}/research-exports/${a.brief}/authz-test.md`, mimeType: "text/markdown", byteSize: 3 });
    a.export = Number(exp[0].insertId);
  }, 60_000);

  afterAll(async () => {
    const db = await dbm?.getDb();
    if (!db || !A || !B) return;
    await db.delete(schema.users).where(drizzleOps.inArray(schema.users.id, [A, B])); // cascades to all child rows
  });

  const notFound = /not found/i;

  it("subjects, courses, topics, plans, items, sessions", async () => {
    await expect(dbm.updateSubject(B, a.subject, { name: "pwned" })).rejects.toThrow(notFound);
    await expect(dbm.deleteSubject(B, a.subject)).rejects.toThrow(notFound);
    await expect(dbm.getSubjectActivities(B, a.subject)).rejects.toThrow(notFound);
    await expect(dbm.updateCourse(B, a.course, { name: "pwned" })).rejects.toThrow(notFound);
    await expect(dbm.deleteCourse(B, a.course)).rejects.toThrow(notFound);
    await expect(dbm.updateTopic(B, a.topic, { name: "pwned" })).rejects.toThrow(notFound);
    await expect(dbm.deleteTopic(B, a.topic)).rejects.toThrow(notFound);
    await expect(dbm.updateStudyPlan(B, a.plan, { title: "pwned" })).rejects.toThrow(notFound);
    await expect(dbm.deleteStudyPlan(B, a.plan)).rejects.toThrow(notFound);
    await expect(dbm.updateStudyPlanItem(B, a.planItem, { title: "pwned" })).rejects.toThrow(notFound);
    await expect(dbm.toggleStudyPlanItem(B, a.planItem, true)).rejects.toThrow(notFound);
    await expect(dbm.updateStudySession(B, a.session, { minutesStudied: 99 })).rejects.toThrow(notFound);
  });

  it("cannot attach new resources to another user's parent", async () => {
    await expect(dbm.createCourse(B, { subjectId: a.subject, name: "x" })).rejects.toThrow(notFound);
    await expect(dbm.createTopic(B, { subjectId: a.subject, name: "x" })).rejects.toThrow(notFound);
    await expect(dbm.createStudyPlan(B, { subjectId: a.subject, title: "x" })).rejects.toThrow(notFound);
    await expect(dbm.createStudyPlanItem(B, { planId: a.plan, title: "x", estimatedMinutes: 30 })).rejects.toThrow(notFound);
    await expect(dbm.createStudySession(B, { subjectId: a.subject, startedAt: new Date(), minutesStudied: 5 })).rejects.toThrow(notFound);
    await expect(dbm.createStudySession(B, { planItemId: a.planItem, startedAt: new Date(), minutesStudied: 5 })).rejects.toThrow(notFound);
    await expect(dbm.recordActiveStudyTime(B, { minutes: 1, subjectId: a.subject })).rejects.toThrow(notFound);
    await expect(chat.createChatConversation(B, { learningMode: "teach", subjectId: a.subject })).rejects.toThrow(notFound);
    await expect(research.createResearchBrief(B, { title: "x", researchQuestion: "a long enough question here", subjectId: a.subject })).rejects.toThrow(notFound);
    await expect(docs.updateDocumentSubject(A, a.doc, bSubjectId)).rejects.toThrow(notFound); // A cannot move own doc into B's subject
  });

  it("listings never include another user's rows", async () => {
    expect((await dbm.listSubjects(B)).some(s => s.id === a.subject)).toBe(false);
    expect(await dbm.listCourses(B)).toEqual([]);
    expect(await dbm.listTopics(B)).toEqual([]);
    expect(await dbm.listStudyPlans(B)).toEqual([]);
    expect(await docs.listPrivateDocuments(B)).toEqual([]);
    expect((await notes.listStudyNotes(B)).some(n => n.id === a.note)).toBe(false);
    expect((await notes.listRevisionGuides(B)).some(g => g.id === a.guide)).toBe(false);
    expect((await chat.listChatConversations(B)).some(c => c.id === a.conversation)).toBe(false);
    expect((await learn.listFlashcards(B)).some(c => c.id === a.card)).toBe(false);
    expect((await research.listResearchBriefs(B)).some(r => r.id === a.brief)).toBe(false);
  });

  it("documents: download, move, delete and use as AI context", async () => {
    await expect(docs.getPrivateDocumentDownload(B, a.doc)).rejects.toThrow(notFound);
    await expect(docs.updateDocumentSubject(B, a.doc, null)).rejects.toThrow(notFound);
    await expect(docs.deletePrivateDocument(B, a.doc)).rejects.toThrow(notFound);
    await expect(notes.askDocumentGrounded(B, { documentId: a.doc, question: "What does it say?" })).rejects.toThrow();
    const input = { title: "x", scopeType: "document" as const, scopeLabel: "all", documentId: a.doc };
    await expect(notes.generateStudyNotes(B, input)).rejects.toThrow();
    await expect(notes.generateRevisionGuide(B, input)).rejects.toThrow();
    await expect(learn.generateQuiz(B, { title: "x", topic: "x", documentId: a.doc, scopeType: "document", questionCount: 3, difficulty: "easy" })).rejects.toThrow();
    await expect(learn.generateFlashcards(B, { topic: "x", documentId: a.doc, scopeType: "document" })).rejects.toThrow();
  });

  it("notes, sticky notes", async () => {
    await expect(notes.getStudyNote(B, a.note)).rejects.toThrow(notFound);
    await expect(notes.addStickyNote(B, a.note, { content: "x", color: "yellow" })).rejects.toThrow(notFound);
    await expect(notes.deleteStudyNote(B, a.note)).rejects.toThrow(notFound);
    await expect(notes.deleteRevisionGuide(B, a.guide)).rejects.toThrow(notFound);
    // ...and the attempt must not have deleted anything of A's
    expect((await notes.listRevisionGuides(A)).some(g => g.id === a.guide)).toBe(true);
    expect((await notes.listStudyNotes(A)).some(n => n.id === a.note)).toBe(true);
  });

  it("chat conversations and document-grounded chat", async () => {
    await expect(chat.getChatConversation(B, a.conversation)).rejects.toThrow(notFound);
    await expect(chat.sendChatMessage(B, { conversationId: a.conversation, content: "hi" })).rejects.toThrow(notFound);
    await expect(chat.regenerateChatMessage(B, a.conversation)).rejects.toThrow(notFound);
    await expect(chat.sendChatMessage(B, { conversationId: bConversationId, content: "summarise", documentId: a.doc })).rejects.toThrow();
  });

  it("honors changed tutor modes and keeps the owned PDF on regeneration", async () => {
    const db = (await dbm.getDb())!;
    await db.insert(schema.documentChunks).values({ userId: A, documentId: a.doc, chunkIndex: 0, content: "The lecture states that the subnet has 62 usable host addresses.", tokenCount: 13, contentHash: "qa-chat-grounding-test" });
    const llm = vi.mocked((await import("../_core/llm")).invokeLLM);
    const reply = { id: "mock", created: 1, model: "test-model", choices: [{ index: 0, message: { role: "assistant" as const, content: "The lecture says 62 usable host addresses." }, finish_reason: "stop" }] };
    llm.mockResolvedValueOnce(reply).mockResolvedValueOnce(reply);
    const sent = await chat.sendChatMessage(A, { conversationId: a.conversation, documentId: a.doc, content: "How many usable host addresses?", learningMode: "step_by_step" });
    expect((await chat.getChatConversation(A, a.conversation)).conversation.learningMode).toBe("step_by_step");
    expect(JSON.stringify(llm.mock.calls.at(-1)?.[0].messages)).toContain("numbered reasoning steps");
    expect(JSON.stringify(llm.mock.calls.at(-1)?.[0].messages)).toContain("62 usable host addresses");
    const regenerated = await chat.regenerateChatMessage(A, a.conversation, "simplify");
    expect(JSON.stringify(llm.mock.calls.at(-1)?.[0].messages)).toContain("plain language");
    expect(JSON.stringify(llm.mock.calls.at(-1)?.[0].messages)).toContain("62 usable host addresses");
    expect((await chat.getChatConversation(A, a.conversation)).conversation.learningMode).toBe("simplify");
    const sources = await db.select().from(schema.messageSources).where(drizzleOps.inArray(schema.messageSources.messageId, [sent.id, regenerated.id]));
    expect(sources).toHaveLength(2);
    expect(sources.every(source => source.documentId === a.doc && source.userId === A)).toBe(true);
  });

  it("strict PDF tutor saves selection, refuses cross-user files and renders only verified passages", async () => {
    const db = (await dbm.getDb())!;
    const quote = "The /26 subnet mask is 255.255.255.192.";
    await db.update(schema.documents).set({ extractedText: "[Page 2]\nA lecture about IPv4 subnetting explains the network prefix. " + quote }).where(drizzleOps.eq(schema.documents.id, a.doc));
    const llm = vi.mocked((await import("../_core/llm")).invokeLLM);
    const before = llm.mock.calls.length;
    await expect(chat.createChatConversation(B, { learningMode:"pdf_qa", documentIds:[a.doc] })).rejects.toThrow(notFound);
    expect(llm.mock.calls.length).toBe(before);
    expect((await chat.listTutorDocuments(B)).some(d=>d.id===a.doc)).toBe(false);
    expect((await chat.listTutorDocuments(A)).some(d=>d.id===a.doc)).toBe(true);
    const thread=await chat.createChatConversation(A,{learningMode:"pdf_qa",documentIds:[a.doc]});
    expect(thread.learningMode).toBe("pdf_qa");
    expect(thread.documentIds).toEqual([a.doc]);
    const reply=(content:string)=>({id:"mock",created:1,model:"test-model",choices:[{index:0,message:{role:"assistant" as const,content},finish_reason:"stop"}]});
    llm.mockResolvedValueOnce(reply(JSON.stringify({notFound:false,citations:[{id:1,quote}],answer:"Invented calculation: 11111100"})));
    const sent=await chat.sendChatMessage(A,{conversationId:thread.id,content:"What is the subnet mask?"});
    expect(sent.content).toContain(quote);
    expect(sent.content).toContain("page 2");
    expect(sent.content).not.toContain("11111100");
    expect((await chat.getChatConversation(A,thread.id)).messages.every(m=>m.role!=="system")).toBe(true);
    expect((await chat.listChatConversations(A)).find(c=>c.id===thread.id)?.documentIds).toEqual([a.doc]);
    llm.mockResolvedValueOnce(reply(JSON.stringify({notFound:true,citations:[]})));
    const missing=await chat.regenerateChatMessage(A,thread.id);
    expect(missing.content).toContain("couldn't find a supported answer");
    expect((await chat.getChatConversation(A,thread.id)).conversation.documentIds).toEqual([a.doc]);
    llm.mockResolvedValueOnce(reply("The general explanation is independent of the PDF."));
    await chat.regenerateChatMessage(A,thread.id,"step_by_step");
    expect((await chat.getChatConversation(A,thread.id)).conversation.learningMode).toBe("step_by_step");
    expect((await chat.getChatConversation(A,thread.id)).conversation.documentIds).toEqual([]);
    expect(JSON.stringify(llm.mock.calls.at(-1)?.[0].messages)).not.toContain("PDF evidence finder");
  });

  it("quizzes and flashcards", async () => {
    await expect(learn.getQuiz(B, a.quiz)).rejects.toThrow(notFound);
    await expect(learn.submitQuiz(B, a.quiz, [])).rejects.toThrow(notFound);
    await expect(learn.reviewFlashcard(B, a.card, "good")).rejects.toThrow();
  });

  it("persists the owner's scored attempt, every answer and card review, without exposing them to another user", async () => {
    const quiz = await learn.getQuiz(A,a.quiz);
    const result = await learn.submitQuiz(A,a.quiz,[{questionId:quiz.questions[0].id,answer:"a"}]);
    expect(result.score).toBe(1);
    const rows = await learn.listQuizAttemptHistory(A);
    expect(rows.some(row=>row.id===result.attemptId && row.score===1 && row.totalQuestions===1)).toBe(true);
    const db=(await dbm.getDb())!;
    const answers=await db.select().from(schema.attemptAnswers).where(drizzleOps.eq(schema.attemptAnswers.attemptId,result.attemptId));
    expect(answers).toHaveLength(1);
    expect(answers[0].isCorrect).toBe(true);
    await learn.reviewFlashcard(A,a.card,"good");
    expect((await learn.listFlashcardReviewHistory(A)).some(r=>r.flashcardId===a.card&&r.outcome==="good")).toBe(true);
    expect((await learn.listQuizAttemptHistory(B)).some(row=>row.id===result.attemptId)).toBe(false);
    expect((await learn.listFlashcardReviewHistory(B)).some(row=>row.flashcardId===a.card)).toBe(false);
  });

  it("research briefs, sources and exports", async () => {
    await expect(research.getResearchBrief(B, a.brief)).rejects.toThrow(notFound);
    await expect(research.addResearchSource(B, a.brief, { title: "x" })).rejects.toThrow(notFound);
    await expect(research.listResearchExports(B, a.brief)).rejects.toThrow(notFound);
    await expect(research.getResearchExportDownload(B, a.export)).rejects.toThrow(notFound);
    await expect(research.exportResearchBrief(B, a.brief)).rejects.toThrow(notFound);
    await expect(research.synthesizeResearchBrief(B, a.brief)).rejects.toThrow(notFound);
  });

  it("storage keys are bound to their owner", () => {
    expect(store.assertKeyOwnedByUser(aDocKey, A)).toBe(aDocKey);
    expect(() => store.assertKeyOwnedByUser(aDocKey, B)).toThrow();
  });
});

