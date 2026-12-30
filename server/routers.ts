import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { availableChatModels, createChatConversation, getChatConversation, listChatConversations, listTutorDocuments, regenerateChatMessage, sendChatMessage } from "./chatService";
import { deletePrivateDocument, listPrivateDocuments, updateDocumentSubject } from "./documentService";
import { generateFlashcards, generateQuiz, getQuiz, listFlashcardReviewHistory, listFlashcards, listQuizAttemptHistory, reviewFlashcard, submitQuiz } from "./learningArtifactsService";
import { addResearchSource, createResearchBrief, createResearchBriefFromTopic, exportResearchBrief, getResearchBrief, getResearchExportDownload, listResearchBriefs, listResearchExports, summarizeSourceUrl, synthesizeResearchBrief } from "./researchService";
import { searchResearchVideos } from "./youtubeService";
import { searchCommunityPerspectives } from "./serpapiService";
import { addStickyNote, askDocumentGrounded, deleteRevisionGuide, deleteStudyNote, generateRevisionGuide, generateStudyNotes, getStudyNote, listRevisionGuides, listStudyNotes } from "./notesService";
import { COOKIE_NAME } from "../shared/const";
import { SafeFetchError } from "./security/ssrf";
import { StorageUnavailableError } from "./storage";
import { isSafeUserMessage, safeErrorMessage } from "./security/errors";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { limitedProcedure, protectedProcedure, publicProcedure, router } from "./_core/trpc";
import { createCourse, createStudyPlan, createStudyPlanItem, createStudySession, createSubject, createTopic, deleteCourse, deleteStudyPlan, deleteSubject, deleteTopic, ensureProfile, getDashboardData, getSubjectActivities, listCourses, listStudyPlans, listSubjects, listTopics, recordActiveStudyTime, toggleStudyPlanItem, updateCourse, updateProfile, updateStudyPlan, updateStudyPlanItem, updateStudySession, updateSubject, updateTopic } from "./db";
import { httpUrl, chatDocumentIdsInput, chatConversationInput, chatMessageInput, courseInput, flashcardGenerationInput, learningModeInput, profileInput, quizGenerationInput, studyPlanInput, studyPlanItemInput, studySessionInput, subjectInput, topicInput } from "./validators";

function toApiError(error: unknown): never {
  if (error instanceof TRPCError) throw error;
  if (error instanceof SafeFetchError) throw new TRPCError({ code: "BAD_REQUEST", message: error.userMessage });
  if (error instanceof StorageUnavailableError) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: error.message });
  const message = error instanceof Error ? error.message : "";
  if (/database (connection )?is not (available|configured)/i.test(message)) {
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "The service is temporarily unavailable. Please try again shortly." });
  }
  if (message.endsWith("not found.") && isSafeUserMessage(message)) throw new TRPCError({ code: "NOT_FOUND", message });
  // Everything else: only vetted user-facing messages pass; internal details become a generic message.
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: safeErrorMessage(error, undefined, { production: true }) });
}


export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
  }),
  workspace: router({
    bootstrap: protectedProcedure.query(async ({ ctx }) => { try { return await ensureProfile(ctx.user.id, ctx.user.name); } catch (error) { return toApiError(error); } }),
    dashboard: protectedProcedure.query(async ({ ctx }) => { try { return await getDashboardData(ctx.user.id); } catch (error) { return toApiError(error); } }),
    recordActiveTime: protectedProcedure.input(z.object({ minutes: z.number().min(0.1).max(180), subjectId: z.number().int().positive().nullable().optional() })).mutation(async ({ ctx, input }) => { try { return await recordActiveStudyTime(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    updateProfile: protectedProcedure.input(profileInput).mutation(async ({ ctx, input }) => { try { return await updateProfile(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
  }),
  academic: router({
    listSubjects: protectedProcedure.query(async ({ ctx }) => { try { return await listSubjects(ctx.user.id); } catch (error) { return toApiError(error); } }),
    getSubjectActivities: protectedProcedure.input(z.object({ subjectId: z.number().int().positive() })).query(async ({ ctx, input }) => { try { return await getSubjectActivities(ctx.user.id, input.subjectId); } catch (error) { return toApiError(error); } }),
    createSubject: protectedProcedure.input(subjectInput).mutation(async ({ ctx, input }) => { try { return await createSubject(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    updateSubject: protectedProcedure.input(z.object({ id: z.number().int().positive(), data: subjectInput.partial() })).mutation(async ({ ctx, input }) => { try { return await updateSubject(ctx.user.id, input.id, input.data); } catch (error) { return toApiError(error); } }),
    deleteSubject: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { await deleteSubject(ctx.user.id, input.id); return { success: true } as const; } catch (error) { return toApiError(error); } }),
    listCourses: protectedProcedure.input(z.object({ subjectId: z.number().int().positive().optional() }).optional()).query(async ({ ctx, input }) => { try { return await listCourses(ctx.user.id, input?.subjectId); } catch (error) { return toApiError(error); } }),
    createCourse: protectedProcedure.input(courseInput).mutation(async ({ ctx, input }) => { try { return await createCourse(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    updateCourse: protectedProcedure.input(z.object({ id: z.number().int().positive(), data: courseInput.omit({ subjectId: true }).partial() })).mutation(async ({ ctx, input }) => { try { return await updateCourse(ctx.user.id, input.id, input.data); } catch (error) { return toApiError(error); } }),
    deleteCourse: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { await deleteCourse(ctx.user.id, input.id); return { success: true } as const; } catch (error) { return toApiError(error); } }),
    listTopics: protectedProcedure.input(z.object({ subjectId: z.number().int().positive().optional() }).optional()).query(async ({ ctx, input }) => { try { return await listTopics(ctx.user.id, input?.subjectId); } catch (error) { return toApiError(error); } }),
    createTopic: protectedProcedure.input(topicInput).mutation(async ({ ctx, input }) => { try { return await createTopic(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    updateTopic: protectedProcedure.input(z.object({ id: z.number().int().positive(), data: topicInput.pick({ name: true, notes: true }).partial() })).mutation(async ({ ctx, input }) => { try { return await updateTopic(ctx.user.id, input.id, input.data); } catch (error) { return toApiError(error); } }),
    deleteTopic: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { await deleteTopic(ctx.user.id, input.id); return { success: true } as const; } catch (error) { return toApiError(error); } }),
  }),
  planner: router({
    list: protectedProcedure.query(async ({ ctx }) => { try { return await listStudyPlans(ctx.user.id); } catch (error) { return toApiError(error); } }),
    createPlan: protectedProcedure.input(studyPlanInput).mutation(async ({ ctx, input }) => { try { return await createStudyPlan(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    updatePlan: protectedProcedure.input(z.object({ id: z.number().int().positive(), data: studyPlanInput.omit({ subjectId: true }).partial() })).mutation(async ({ ctx, input }) => { try { return await updateStudyPlan(ctx.user.id, input.id, input.data); } catch (error) { return toApiError(error); } }),
    deletePlan: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { await deleteStudyPlan(ctx.user.id, input.id); return { success: true } as const; } catch (error) { return toApiError(error); } }),
    createItem: protectedProcedure.input(studyPlanItemInput).mutation(async ({ ctx, input }) => { try { return await createStudyPlanItem(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    updateItem: protectedProcedure.input(z.object({ id: z.number().int().positive(), data: studyPlanItemInput.omit({ planId: true }).partial() })).mutation(async ({ ctx, input }) => { try { return await updateStudyPlanItem(ctx.user.id, input.id, input.data); } catch (error) { return toApiError(error); } }),
    setItemCompletion: protectedProcedure.input(z.object({ id: z.number().int().positive(), completed: z.boolean() })).mutation(async ({ ctx, input }) => { try { return await toggleStudyPlanItem(ctx.user.id, input.id, input.completed); } catch (error) { return toApiError(error); } }),
    logSession: protectedProcedure.input(studySessionInput).mutation(async ({ ctx, input }) => { try { return await createStudySession(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    updateSession: protectedProcedure.input(z.object({ id: z.number().int().positive(), data: studySessionInput.partial() })).mutation(async ({ ctx, input }) => { try { return await updateStudySession(ctx.user.id, input.id, input.data); } catch (error) { return toApiError(error); } }),
  }),
  chat: router({
    documents: protectedProcedure.query(async ({ ctx }) => { try { return await listTutorDocuments(ctx.user.id); } catch (error) { return toApiError(error); } }),
    list: protectedProcedure.query(async ({ ctx }) => { try { return await listChatConversations(ctx.user.id); } catch (error) { return toApiError(error); } }),
    models: protectedProcedure.query(async () => { try { return await availableChatModels(); } catch (error) { return toApiError(error); } }),
    create: protectedProcedure.input(chatConversationInput).mutation(async ({ ctx, input }) => { try { return await createChatConversation(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    get: protectedProcedure.input(z.object({ conversationId: z.number().int().positive() })).query(async ({ ctx, input }) => { try { return await getChatConversation(ctx.user.id, input.conversationId); } catch (error) { return toApiError(error); } }),
    send: limitedProcedure("aiChat").input(chatMessageInput).mutation(async ({ ctx, input }) => { try { return await sendChatMessage(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    regenerate: limitedProcedure("aiChat").input(z.object({ conversationId: z.number().int().positive(), learningMode: learningModeInput.optional(), documentIds: chatDocumentIdsInput.optional() })).mutation(async ({ ctx, input }) => { try { return await regenerateChatMessage(ctx.user.id, input.conversationId, input.learningMode, input.documentIds); } catch (error) { return toApiError(error); } }),
  }),
  documents: router({
    list: protectedProcedure
      .input(z.object({ subjectId: z.number().int().positive().nullable().optional() }).optional())
      .query(async ({ ctx, input }) => {
        try {
          return await listPrivateDocuments(ctx.user.id, input?.subjectId);
        } catch (error) {
          return toApiError(error);
        }
      }),
    updateSubject: protectedProcedure
      .input(z.object({
        documentId: z.number().int().positive(),
        subjectId: z.number().int().positive().nullable()
      }))
      .mutation(async ({ ctx, input }) => {
        try {
          return await updateDocumentSubject(ctx.user.id, input.documentId, input.subjectId);
        } catch (error) {
          return toApiError(error);
        }
      }),
    delete: protectedProcedure
      .input(z.object({ documentId: z.number().int().positive() }))
      .mutation(async ({ ctx, input }) => {
        try {
          return await deletePrivateDocument(ctx.user.id, input.documentId);
        } catch (error) {
          return toApiError(error);
        }
      }),
  }),
  research: router({
    list: protectedProcedure.query(async ({ ctx }) => { try { return await listResearchBriefs(ctx.user.id); } catch (error) { return toApiError(error); } }),
    get: protectedProcedure.input(z.object({ briefId: z.number().int().positive() })).query(async ({ ctx, input }) => { try { return await getResearchBrief(ctx.user.id, input.briefId); } catch (error) { return toApiError(error); } }),
    create: protectedProcedure.input(z.object({ title: z.string().trim().min(3).max(220), researchQuestion: z.string().trim().min(10).max(6000), subjectId: z.number().int().positive().nullable().optional(), topicId: z.number().int().positive().nullable().optional() })).mutation(async ({ ctx, input }) => { try { return await createResearchBrief(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    createFromTopic: protectedProcedure.input(z.object({ topic: z.string().trim().min(3).max(220), subjectId: z.number().int().positive().nullable().optional() })).mutation(async ({ ctx, input }) => { try { return await createResearchBriefFromTopic(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    synthesize: limitedProcedure("research").input(z.object({ briefId: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { return await synthesizeResearchBrief(ctx.user.id, input.briefId); } catch (error) { return toApiError(error); } }),
    addSource: protectedProcedure.input(z.object({ briefId: z.number().int().positive(), title: z.string().trim().min(3).max(300), url: httpUrl.nullable().optional(), note: z.string().trim().max(12000).nullable().optional() })).mutation(async ({ ctx, input }) => { try { return await addResearchSource(ctx.user.id, input.briefId, input); } catch (error) { return toApiError(error); } }),
    videos: limitedProcedure("externalSearch").input(z.object({ query: z.string().trim().min(3).max(240) })).query(async ({ input }) => { try { return await searchResearchVideos(input.query); } catch (error) { return toApiError(error); } }),
    community: limitedProcedure("externalSearch").input(z.object({ query: z.string().trim().min(3).max(240) })).query(async ({ input }) => { try { return await searchCommunityPerspectives(input.query); } catch (error) { return toApiError(error); } }),
    exports: protectedProcedure.input(z.object({ briefId: z.number().int().positive() })).query(async ({ ctx, input }) => { try { return await listResearchExports(ctx.user.id, input.briefId); } catch (error) { return toApiError(error); } }),
    exportDocument: limitedProcedure("research").input(z.object({ briefId: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { return await exportResearchBrief(ctx.user.id, input.briefId); } catch (error) { return toApiError(error); } }),
    downloadExport: protectedProcedure.input(z.object({ exportId: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { return await getResearchExportDownload(ctx.user.id, input.exportId); } catch (error) { return toApiError(error); } }),
    summarizeSourceUrl: limitedProcedure("urlSummary").input(z.object({ url: httpUrl })).mutation(async ({ input }) => { try { return await summarizeSourceUrl(input.url); } catch (error) { return toApiError(error); } }),
  }),
  notes: router({
    list: protectedProcedure
      .input(z.object({ subjectId: z.number().int().positive().nullable().optional() }).optional())
      .query(async ({ ctx, input }) => {
        try {
          return await listStudyNotes(ctx.user.id, input?.subjectId);
        } catch (error) {
          return toApiError(error);
        }
      }),
    get: protectedProcedure.input(z.object({ noteId: z.number().int().positive() })).query(async ({ ctx, input }) => { try { return await getStudyNote(ctx.user.id, input.noteId); } catch (error) { return toApiError(error); } }),
    generate: limitedProcedure("notes").input(z.object({ title: z.string().trim().min(3).max(260), topic: z.string().trim().max(6000).nullable().optional(), subjectId: z.number().int().positive().nullable().optional(), documentId: z.number().int().positive().nullable().optional(), scopeType: z.enum(["topic", "chapter", "section", "range", "document"]), scopeLabel: z.string().trim().min(2).max(300) })).mutation(async ({ ctx, input }) => { try { return await generateStudyNotes(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    addSticky: protectedProcedure.input(z.object({ studyNoteId: z.number().int().positive(), content: z.string().trim().min(1).max(3000), color: z.enum(["yellow", "mint", "lavender", "peach"]) })).mutation(async ({ ctx, input }) => { try { return await addStickyNote(ctx.user.id, input.studyNoteId, input); } catch (error) { return toApiError(error); } }),
    askDocument: limitedProcedure("askDocument").input(z.object({ documentId: z.number().int().positive(), question: z.string().trim().min(2).max(2000), studyNoteId: z.number().int().positive().optional() })).mutation(async ({ ctx, input }) => { try { return await askDocumentGrounded(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    delete: protectedProcedure.input(z.object({ noteId: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { return await deleteStudyNote(ctx.user.id, input.noteId); } catch (error) { return toApiError(error); } }),
  }),
  revision: router({
    list: protectedProcedure
      .input(z.object({ subjectId: z.number().int().positive().nullable().optional() }).optional())
      .query(async ({ ctx, input }) => {
        try {
          return await listRevisionGuides(ctx.user.id, input?.subjectId);
        } catch (error) {
          return toApiError(error);
        }
      }),
    generate: limitedProcedure("revision").input(z.object({ title: z.string().trim().min(3).max(260), topic: z.string().trim().max(6000).nullable().optional(), subjectId: z.number().int().positive().nullable().optional(), documentId: z.number().int().positive().nullable().optional(), scopeType: z.enum(["topic", "chapter", "section", "range", "document"]), scopeLabel: z.string().trim().min(2).max(300) })).mutation(async ({ ctx, input }) => { try { return await generateRevisionGuide(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    delete: protectedProcedure.input(z.object({ revisionId: z.number().int().positive() })).mutation(async ({ ctx, input }) => { try { return await deleteRevisionGuide(ctx.user.id, input.revisionId); } catch (error) { return toApiError(error); } }),
  }),
  quizzes: router({
    generate: limitedProcedure("quiz").input(quizGenerationInput).mutation(async ({ ctx, input }) => { try { return await generateQuiz(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    get: protectedProcedure.input(z.object({ quizId: z.number().int().positive() })).query(async ({ ctx, input }) => { try { return await getQuiz(ctx.user.id, input.quizId); } catch (error) { return toApiError(error); } }),
    submit: protectedProcedure.input(z.object({ quizId: z.number().int().positive(), answers: z.array(z.object({ questionId: z.number().int().positive(), answer: z.string().max(500) })) })).mutation(async ({ ctx, input }) => { try { return await submitQuiz(ctx.user.id, input.quizId, input.answers); } catch (error) { return toApiError(error); } }),
    attempts: protectedProcedure.query(async ({ ctx }) => { try { return await listQuizAttemptHistory(ctx.user.id); } catch (error) { return toApiError(error); } }),
  }),
  flashcards: router({
    list: protectedProcedure.query(async ({ ctx }) => { try { return await listFlashcards(ctx.user.id); } catch (error) { return toApiError(error); } }),
    generate: limitedProcedure("flashcards").input(flashcardGenerationInput).mutation(async ({ ctx, input }) => { try { return await generateFlashcards(ctx.user.id, input); } catch (error) { return toApiError(error); } }),
    review: protectedProcedure.input(z.object({ flashcardId: z.number().int().positive(), outcome: z.enum(["again", "hard", "good", "easy"]) })).mutation(async ({ ctx, input }) => { try { return await reviewFlashcard(ctx.user.id, input.flashcardId, input.outcome); } catch (error) { return toApiError(error); } }),
    reviews: protectedProcedure.query(async ({ ctx }) => { try { return await listFlashcardReviewHistory(ctx.user.id); } catch (error) { return toApiError(error); } }),
  }),
});

export type AppRouter = typeof appRouter;
