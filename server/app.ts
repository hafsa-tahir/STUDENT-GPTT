import express from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./_core/oauth";
import { registerStorageProxy } from "./_core/storageProxy";
import { appRouter } from "./routers";
import { createContext, authenticateSupabaseRequest } from "./_core/context";
import { getPrivateDocumentDownload, uploadPrivatePdf } from "./documentService";
import { getResearchExportFile } from "./researchService";
import { streamLLM } from "./_core/llm";
import { resolveApiUrl } from "./_core/urlResolver";
import { corsMiddleware, securityHeadersMiddleware } from "./security/http";
import { enforceHttpLimit } from "./security/enforce";
import { chargeUsage, getClientIp } from "./security/rateLimit";
import { floodGuard, floodLimitPerIp } from "./security/floodGuard";
import { runCleanup } from "./security/maintenance";
import { sharedSqlExecutor } from "./db";
import { timingSafeEqual } from "node:crypto";
import { logInternalError, logSecurityEvent, newRequestId, safeErrorMessage } from "./security/errors";
import { UPLOAD_LIMITS, UploadRejectedError, base64DecodedSize } from "./security/uploadValidation";
import { StorageUnavailableError } from "./storage";
import { validateRuntimeEnvironment } from "./security/config";

const UPLOAD_PATHS = new Set(["/api/documents/upload", "/documents/upload"]);
const TTS_MAX_CHARS = 300;
const TTS_MAX_AUDIO_BYTES = 2 * 1024 * 1024;

const uploadJsonSchema = z.object({
  fileName: z.string().max(255).optional(),
  mimeType: z.string().max(100).optional(),
  byteSize: z.number().int().nonnegative().max(1024 * 1024 * 1024).optional(),
  subjectId: z.number().int().positive().nullable().optional(),
  includeImages: z.boolean().optional(),
  extractedText: z.string().max(UPLOAD_LIMITS.maxExtractedChars).optional(),
  pageImages: z.array(z.string().max(4 * 1024 * 1024)).max(UPLOAD_LIMITS.maxPageImages).optional(),
  pageCount: z.number().int().positive().max(UPLOAD_LIMITS.maxPages).nullable().optional(),
  fileBase64: z.string().optional(),
});

function safeHeaderNumber(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function safeDecodeHeader(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value) return fallback;
  try {
    return decodeURIComponent(value).slice(0, 255);
  } catch {
    return fallback;
  }
}

/** Reads a fetch Response body with a hard byte cap, aborting before the whole body is buffered. */
async function readBodyWithLimit(response: globalThis.Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return null;
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export function createExpressApp() {
  const env = validateRuntimeEnvironment();
  for (const warning of env.warnings) console.warn(`[Config] ${warning}`);
  for (const error of env.errors) console.error(`[Config] ${error}`);

  const app = express();
  app.disable("x-powered-by");
  // Only trust forwarded headers when a known proxy sits in front (Vercel) or when explicitly configured.
  app.set("trust proxy", process.env.VERCEL || process.env.TRUST_PROXY === "true" ? 1 : false);

  // Correlation id for every request
  app.use((req, res, next) => {
    const requestId = newRequestId();
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    next();
  });

  app.use(securityHeadersMiddleware());
  // Strict, allowlist-based CORS (unapproved origins are rejected; credentials only for approved origins)
  app.use(corsMiddleware());

  // Normalize Netlify / Vercel serverless function path prefixes
  app.use((req, _res, next) => {
    req.url = resolveApiUrl(req);
    if (req.url.startsWith("/.netlify/functions/api")) {
      req.url = req.url.replace("/.netlify/functions/api", "/api");
    }
    next();
  });

  // FLOOD GUARD (first line of defence inside the app, after the edge firewall): per IP, per second, before body parsing,
  // token verification or any database work. 1000 requests/second from one IP cost one Map lookup each and get 429.
  let lastFloodLog = 0;
  app.use((req, res, next) => {
    if (!req.path.startsWith("/api") && !req.path.startsWith("/trpc")) return next();
    if (req.path === "/api/maintenance/cleanup") return next();
    const ip = getClientIp(req as any);
    if (floodGuard.hit(`ip:${ip}`, floodLimitPerIp())) return next();
    if (Date.now() - lastFloodLog > 10_000) {
      lastFloodLog = Date.now();
      logSecurityEvent("rate_limited", { policy: "floodGuardIp", window: "second", path: req.path.slice(0, 80) });
    }
    res.setHeader("Retry-After", "1");
    res.setHeader("Cache-Control", "no-store");
    return res.status(429).json({ error: "Too many requests. Please slow down.", retryAfterSeconds: 1 });
  });

  // Small global body limits. The upload route declares its own (larger, endpoint-specific) parsers below.
  const jsonParser = express.json({ limit: "1mb" });
  const urlencodedParser = express.urlencoded({ limit: "100kb", extended: true });
  app.use((req, res, next) => (UPLOAD_PATHS.has(req.path) ? next() : jsonParser(req, res, next)));
  app.use((req, res, next) => (UPLOAD_PATHS.has(req.path) ? next() : urlencodedParser(req, res, next)));

  app.post(
    ["/api/documents/upload", "/documents/upload"],
    express.json({ limit: UPLOAD_LIMITS.maxJsonBytes }),
    express.raw({ type: ["application/pdf", "application/octet-stream"], limit: UPLOAD_LIMITS.maxPdfBytes }),
    async (req, res) => {
      try {
        const user = await authenticateSupabaseRequest(req);
        if (!user) return res.status(401).json({ error: "Authentication is required." });

        const gate = await enforceHttpLimit(res, "upload", `u:${user.id}`);
        if (!gate.ok) return;
        try {
          // Case 1: JSON payload with pre-extracted text, rendered page images (Vision OCR), and optional base64 binary
          if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
            const parsed = uploadJsonSchema.safeParse(req.body);
            if (!parsed.success) {
              logSecurityEvent("upload_rejected", { userId: user.id, reason: "invalid_payload" });
              return res.status(400).json({ error: "The upload request is not valid." });
            }
            const body = parsed.data;

            const originalName = (body.fileName || safeDecodeHeader(req.headers["x-file-name"], "study-document.pdf")).trim();
            const headerSubject = safeHeaderNumber(req.headers["x-subject-id"]);
            const subjectId = typeof body.subjectId === "number" && body.subjectId > 0 ? body.subjectId : headerSubject;

            let pdfBuffer: Buffer | null = null;
            if (typeof body.fileBase64 === "string" && body.fileBase64.length > 0) {
              if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body.fileBase64) || base64DecodedSize(body.fileBase64) > UPLOAD_LIMITS.maxPdfBytes) {
                logSecurityEvent("upload_rejected", { userId: user.id, reason: "bad_or_oversized_base64" });
                return res.status(413).json({ error: "The uploaded file is too large or not valid." });
              }
              pdfBuffer = Buffer.from(body.fileBase64, "base64");
            }

            const document = await uploadPrivatePdf(user.id, {
              buffer: pdfBuffer,
              name: originalName,
              mimeType: "application/pdf",
              byteSize: body.byteSize,
              subjectId,
              extractedText: body.extractedText || "",
              pageImages: body.pageImages ?? [],
              includeImages: body.includeImages !== false,
              pageCount: body.pageCount ?? null,
            });

            if (document.status === "failed") {
              return res.status(422).json({ error: document.failureReason || "Text extraction failed.", document });
            }
            return res.status(201).json({ document });
          }

          // Case 2: Raw binary upload (must be a PDF; verified by file signature inside uploadPrivatePdf)
          if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(415).json({ error: "Upload a PDF document as application/pdf or JSON." });
          }
          const originalName = safeDecodeHeader(req.headers["x-file-name"], "study-document.pdf");
          const document = await uploadPrivatePdf(user.id, {
            buffer: req.body,
            name: originalName,
            mimeType: "application/pdf",
            subjectId: safeHeaderNumber(req.headers["x-subject-id"]),
            includeImages: true,
          });
          if (document.status === "failed") {
            return res.status(422).json({ error: document.failureReason || "Text extraction failed.", document });
          }
          return res.status(201).json({ document });
        } finally {
          await gate.release();
        }
      } catch (error) {
        if (error instanceof UploadRejectedError) {
          logSecurityEvent("upload_rejected", { reason: error.message.slice(0, 80) });
          return res.status(error.status).json({ error: error.message });
        }
        if (error instanceof StorageUnavailableError) return res.status(503).json({ error: error.message });
        const requestId = logInternalError(error, { requestId: (req as Request & { requestId?: string }).requestId, where: "upload" });
        return res.status(400).json({ error: safeErrorMessage(error, "Upload failed. Please try again."), requestId });
      }
    }
  );

  app.get(["/api/documents/:documentId/download", "/documents/:documentId/download"], async (req, res) => {
    try {
      const user = await authenticateSupabaseRequest(req);
      if (!user) return res.status(401).json({ error: "Authentication is required." });
      const id = Number(req.params.documentId);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid document." });
      // Ownership is verified inside getPrivateDocumentDownload; the URL is a short-lived signed URL.
      const signedUrl = await getPrivateDocumentDownload(user.id, id);
      res.setHeader("Cache-Control", "private, no-store");
      if (req.query.format === "json") return res.json({ url: signedUrl, expiresInSeconds: 60 });
      return res.redirect(302, signedUrl);
    } catch (error) {
      if (error instanceof StorageUnavailableError) return res.status(503).json({ error: error.message });
      return res.status(404).json({ error: "Document not found." });
    }
  });

  app.get(["/api/research-exports/:exportId/download", "/research-exports/:exportId/download"], async (req, res) => {
    try {
      const user = await authenticateSupabaseRequest(req);
      if (!user) return res.status(401).json({ error: "Authentication is required." });
      const id = Number(req.params.exportId);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid research export." });
      const file = await getResearchExportFile(user.id, id);
      const safeFileName = file.fileName.replace(/[^\w.\- ]/g, "_");
      res.status(200).set({ "Content-Type": file.mimeType, "Content-Length": String(file.bytes.byteLength), "Content-Disposition": `attachment; filename="${safeFileName}"; filename*=UTF-8''${encodeURIComponent(safeFileName)}`, "Cache-Control": "private, no-store" });
      return res.send(file.bytes);
    } catch { return res.status(404).json({ error: "Research export not found." }); }
  });

  // Text-to-speech: authenticated, rate-limited POST (text is never placed in the URL / request logs).
  app.get(["/api/tts", "/tts"], (_req, res) => {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST with a JSON body." });
  });

  app.post(["/api/tts", "/tts"], async (req, res) => {
    try {
      if (process.env.TTS_CLOUD_ENABLED === "false") return res.status(404).json({ error: "Cloud narration is disabled." });
      const user = await authenticateSupabaseRequest(req);
      if (!user) return res.status(401).json({ error: "Authentication is required." });
      const gate = await enforceHttpLimit(res, "tts", `u:${user.id}`);
      if (!gate.ok) return;
      try {
        const rawText = typeof req.body?.text === "string" ? req.body.text.trim() : "";
        if (!rawText) return res.status(400).json({ error: "Text is required." });
        const text = rawText.slice(0, TTS_MAX_CHARS);

        // Approved TTS providers only (fixed hosts, never user-controlled URLs). Text is sent to these third parties.
        const ttsUrls = [
          `https://translate.googleapis.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en&q=${encodeURIComponent(text)}`,
          `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en&q=${encodeURIComponent(text)}`,
          `https://api.streamelements.com/kappa/v2/speech?voice=Brian&text=${encodeURIComponent(text)}`,
        ];

        for (const url of ttsUrls) {
          try {
            const upstream = await fetch(url, {
              headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" },
              redirect: "error",
              signal: AbortSignal.timeout(10000),
            });
            const contentType = upstream.headers.get("content-type") || "";
            if (!upstream.ok || !/^audio\//i.test(contentType)) continue;
            const buffer = await readBodyWithLimit(upstream, TTS_MAX_AUDIO_BYTES);
            if (buffer && buffer.length > 100) {
              res.status(200).set({
                "Content-Type": "audio/mpeg",
                "Content-Length": String(buffer.length),
                "Cache-Control": "private, no-store",
              });
              return res.send(buffer);
            }
          } catch {
            // try next TTS provider
          }
        }
        return res.status(502).json({ error: "TTS audio stream unavailable." });
      } finally {
        await gate.release();
      }
    } catch {
      return res.status(500).json({ error: "TTS failed." });
    }
  });

  app.post(["/api/chat/stream", "/chat/stream"], async (req, res) => {
    try {
      const user = await authenticateSupabaseRequest(req);
      if (!user) return res.status(401).json({ error: "Authentication is required." });
      const gate = await enforceHttpLimit(res, "aiChat", `u:${user.id}`, { concurrency: true });
      if (!gate.ok) return;
      try {
        const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";
        if (!content || content.length > 12000) return res.status(400).json({ error: "A valid study question is required." });
        const upstream = await streamLLM({ messages: [{ role: "system", content: "You are StudentGPT, a careful academic assistant. Use concise Markdown and acknowledge uncertainty rather than inventing claims." }, { role: "user", content }], maxTokens: 1500 });
        if (!upstream.body) throw new Error("The AI provider did not return a response stream.");
        res.status(200).set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
        const reader = upstream.body.getReader(); const decoder = new TextDecoder(); let cancelled = false;
        res.on("close", () => { cancelled = true; reader.cancel().catch(() => undefined); });
        let streamedChars = 0;
        while (!cancelled) { const { done, value } = await reader.read(); if (done) break; const chunk = decoder.decode(value, { stream: true }); streamedChars += chunk.length; res.write(chunk); }
        // Streaming responses carry no usage report: charge an estimate (about 4 characters per token) to the daily AI budget.
        await chargeUsage({ policy: "aiTokens", identity: `u:${user.id}`, amount: Math.ceil((content.length + streamedChars) / 4) });
        res.end();
      } finally {
        await gate.release();
      }
    } catch (error) {
      logInternalError(error, { requestId: (req as Request & { requestId?: string }).requestId, where: "chat-stream" });
      if (!res.headersSent) res.status(500).json({ error: "The response stream is unavailable. Please try again." }); else res.end();
    }
  });

  const DEFAULT_SUPABASE_URL = "";
  const DEFAULT_SUPABASE_ANON_KEY = "";

  app.get(["/health", "/api", "/api/health"], (_req, res) => {
    res.json({ status: "ok", service: "StudentGPT API", timestamp: new Date().toISOString() });
  });

  // IP-based limits for unauthenticated endpoints
  app.use(["/api/auth", "/auth", "/api/oauth"], async (req: Request, res: Response, next) => {
    const gate = await enforceHttpLimit(res, "ipUnauthenticated", `ip:${getClientIp(req as any)}`);
    if (gate.ok) return next();
  });

  app.get(["/api/auth/supabase-config", "/auth/supabase-config"], (_req, res) => {
    const url = process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL;
    const anonKey = process.env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY;
    if (!url || !anonKey) {
      return res.status(503).json({ error: "Authentication is not configured." });
    }
    // The anon key is public by design (row-level security protects data). The service-role key is never returned.
    return res.json({ url, anonKey });
  });

  // Daily maintenance (Vercel Cron sends "Authorization: Bearer $CRON_SECRET"). Disabled (404) unless CRON_SECRET is set.
  app.get("/api/maintenance/cleanup", async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (!secret || secret.length < 16) return res.status(404).json({ error: { message: "Route not found." } });
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(secret);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      logSecurityEvent("unauthorized_access", { path: "/api/maintenance/cleanup" });
      return res.status(401).json({ error: "Unauthorized." });
    }
    try {
      const budget = Number(process.env.CLEANUP_TIME_BUDGET_MS);
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, deleted: await runCleanup(sharedSqlExecutor, { timeBudgetMs: Number.isFinite(budget) && budget > 0 ? budget : 8000 }) });
    } catch (error) {
      logInternalError(error, { requestId: (req as Request & { requestId?: string }).requestId, where: "cleanup" });
      return res.status(500).json({ error: "Cleanup failed." });
    }
  });

  registerStorageProxy(app);
  registerOAuthRoutes(app);

  // tRPC API middleware mounted on all route variations
  const trpcHandler = createExpressMiddleware({
    router: appRouter,
    // The client uses httpLink (one call per HTTP request). Batching is disabled so one request can never carry
    // hundreds of procedure calls past the per-request flood guard.
    allowBatching: false,
    createContext,
    onError({ error, ctx }) {
      if (error.code === "INTERNAL_SERVER_ERROR") {
        logInternalError(error, { requestId: ctx?.requestId, where: "trpc" });
      }
    },
  });

  app.use("/.netlify/functions/api/trpc", trpcHandler);
  app.use("/.netlify/functions/api/api/trpc", trpcHandler);
  app.use("/api/trpc", trpcHandler);
  app.use("/trpc", trpcHandler);

  // Catch-all JSON fallback for any unhandled API requests
  app.use(["/api", "/trpc", "/.netlify"], (_req, res) => {
    res.status(404).json({ error: { message: "Route not found." } });
  });

  // Global Express error handler: no stack traces, SQL, paths or provider responses leave the server.
  app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const requestId = logInternalError(err, { requestId: (req as Request & { requestId?: string }).requestId, where: "express" });
    const status = typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
    const message = status === 413 ? "The request is too large." : status === 400 ? "The request could not be understood." : "Internal server error.";
    res.status(status).json({ error: { message, requestId } });
  });

  return app;
}
