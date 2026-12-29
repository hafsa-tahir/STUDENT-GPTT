import crypto from "node:crypto";
import { hasReadableDocumentText, UNREADABLE_DOCUMENT_MESSAGE } from "../shared/documentIntegrity";
import { and, desc, eq } from "drizzle-orm";
import { documentChunks, documentJobs, documents } from "../drizzle/schema";
import { ENV } from "./_core/env";
import { checkRateLimit } from "./security/rateLimit";
import { isProviderCoolingDown, markProviderLimited, parseRetryAfterSeconds, reserveProviderRequest, settleProviderUsage, trackProviderUsage } from "./security/providerQuota";
import { assertOwnedSubject, getDb } from "./db";
import { storageGetSignedUrl, storagePut, storageRemove } from "./storage";
import {
  UPLOAD_LIMITS,
  UploadRejectedError,
  detectFileType,
  parseImageDataUrl,
  sanitizeFileName,
  withProcessingBudget,
} from "./security/uploadValidation";

const MAX_PDF_BYTES = UPLOAD_LIMITS.maxPdfBytes;

function databaseOrThrow<T>(value: T | null): T {
  if (!value) throw new Error("The database connection is not available.");
  return value;
}

function textChunks(text: string, size = 1600, overlap = 250) {
  const clean = text.replace(/[^\S\n]+/g, " ").trim();
  const chunks: string[] = [];
  for (let start = 0; start < clean.length; start += size - overlap) {
    const chunk = clean.slice(start, start + size).trim();
    if (chunk.length > 10) chunks.push(chunk);
    if (start + size >= clean.length) break;
  }
  if (chunks.length === 0 && clean.length > 0) chunks.push(clean);
  return chunks;
}

/**
 * Uses AI Vision (Groq Llama-4-Scout Vision & Google Gemini Multimodal)
 * to perform OCR on scanned PDFs and describe images, diagrams, charts, and equations.
 */
async function extractVisualContentWithAI(options: {
  userId: number;
  pageCount: number;
  fileName: string;
  pageImages?: string[];
  pdfBuffer?: Buffer | null;
  hasExistingText: boolean;
}): Promise<string> {
  const { userId, pageCount, fileName, pageImages = [], pdfBuffer, hasExistingText } = options;
  const validImages = pageImages
    .filter(img => typeof img === "string" && img.startsWith("data:image/"))
    .slice(0, 4);

  const visionPrompt = hasExistingText
    ? `You are analyzing visual snapshots from the academic document "${fileName}".
Extract and describe:
1. Any diagrams, charts, graphs, figures, tables, or illustrations shown on these pages (explain all labels, axes, arrows, and relationships in detail so a student can study from your description).
2. Any mathematical formulas, equations, or chemical structures shown in images.
3. Any text inside images or slides that might be missing from standard text extraction.
Be thorough, clear, and well-structured.`
    : `You are performing high-accuracy academic OCR and visual diagram analysis on "${fileName}".
Transcribe and explain ALL content visible on these pages:
1. Every heading, paragraph, bullet point, table, and caption verbatim.
2. Every mathematical formula or equation in clean LaTeX.
3. Detailed descriptions of every diagram, chart, figure, circuit, or illustration, including all labels and relationships.
Output clean, comprehensive academic study text.`;

  // Bound all OCR attempts together and meter every provider call (including failures).
  const deadline = Date.now() + 45_000;
  async function meteredFetch(providerKey: string, url: string, init: RequestInit, inputTokens: number, outputBudget: number) {
    if (Date.now() >= deadline || await isProviderCoolingDown(providerKey)) return null;
    const estimate = inputTokens + outputBudget;
    const gate = await checkRateLimit({ policy: "aiTokens", identity: `u:${userId}`, cost: estimate });
    if (!gate.allowed) return null;
    const reservation = await reserveProviderRequest(providerKey, estimate);
    if (!reservation.allowed) return null;
    const usage = { providerKey, promptTokens: inputTokens, completionTokens: outputBudget };
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(20_000, remaining)) });
      if (response.status === 429) await markProviderLimited(providerKey, parseRetryAfterSeconds(response.headers.get("retry-after")));
      return response;
    } finally {
      // Multimodal token counts vary; account conservatively using the budget, even on failed calls.
      if (reservation.reserved) await settleProviderUsage({ ...usage, reservedTokens: reservation.reservedTokens });
      else await trackProviderUsage(usage);
    }
  }
  const imageTokens = Math.ceil(visionPrompt.length / 4) + Math.max(1, validImages.length) * 2_000;

  // 1. Try Groq Vision (meta-llama/llama-4-scout-17b-16e-instruct) when page images are available
  if (validImages.length > 0 && ENV.groqApiKeys.length > 0) {
    for (const key of ENV.groqApiKeys) {
      try {
        const contentParts: any[] = [{ type: "text", text: visionPrompt }];
        for (const dataUrl of validImages) {
          contentParts.push({
            type: "image_url",
            image_url: { url: dataUrl },
          });
        }

        const res = await meteredFetch("groq:meta-llama/llama-4-scout-17b-16e-instruct", "https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "meta-llama/llama-4-scout-17b-16e-instruct",
            messages: [{ role: "user", content: contentParts }],
            temperature: 0.2,
            max_tokens: 3500,
          }),
        }, imageTokens, 3500);

        if (res?.ok) {
          const data: any = await res.json();
          const text = data?.choices?.[0]?.message?.content;
          if (hasReadableDocumentText(text)) {
            return text.trim();
          }
        }
      } catch (err) {
        console.warn("[Groq Vision OCR Notice]:", err);
      }
    }
  }

  // 2. Try Google Gemini Native Multimodal API (accepts both pageImages AND raw application/pdf inlineData!)
  if (ENV.geminiApiKeys.length > 0 && (validImages.length > 0 || (pdfBuffer && pdfBuffer.length > 0 && pdfBuffer.length <= 8 * 1024 * 1024))) {
    const geminiModels = ["gemini-2.5-flash", "gemini-2.0-flash"];
    for (const key of ENV.geminiApiKeys) {
      for (const model of geminiModels) {
        try {
          const parts: any[] = [{ text: visionPrompt }];

          if (validImages.length > 0) {
            for (const dataUrl of validImages) {
              const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
              if (match) {
                parts.push({
                  inline_data: {
                    mime_type: match[1],
                    data: match[2],
                  },
                });
              }
            }
          } else if (pdfBuffer && pdfBuffer.subarray(0, 4).equals(Buffer.from("%PDF"))) {
            parts.push({
              inline_data: {
                mime_type: "application/pdf",
                data: pdfBuffer.toString("base64"),
              },
            });
          }

          if (parts.length <= 1) continue;

          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
          const res = await meteredFetch(`gemini:${model}`, url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts }],
              generationConfig: { temperature: 0.2, maxOutputTokens: 4096 },
            }),
          }, validImages.length ? imageTokens : Math.max(1, pageCount) * 2_000, 4096);

          if (res?.ok) {
            const data: any = await res.json();
            const text = data?.candidates?.[0]?.content?.parts
              ?.map((p: any) => p?.text || "")
              .join("\n")
              .trim();
            if (hasReadableDocumentText(text)) {
              return text;
            }
          }
        } catch (err) {
          console.warn(`[Gemini Vision (${model}) Notice]:`, err);
        }
      }
    }
  }

  return "";
}

export interface UploadPrivatePdfInput {
  buffer?: Buffer | null;
  name: string;
  mimeType?: string;
  byteSize?: number;
  subjectId?: number | null;
  extractedText?: string | null;
  pageImages?: string[];
  includeImages?: boolean;
  pageCount?: number | null;
}

export async function uploadPrivatePdf(userId: number, file: UploadPrivatePdfInput) {
  const safeName = sanitizeFileName(file.name);

  // Validate the runtime type at the service boundary, not just the TypeScript annotation.
  // Copy into a real Buffer before using byte-oriented properties or handing data to parsers.
  const sourceBuffer: unknown = file.buffer;
  if (!Buffer.isBuffer(sourceBuffer)) {
    throw new UploadRejectedError("The original file is required. Choose a smaller file and re-upload it.", 422);
  }
  const sourceByteSize = Buffer.byteLength(sourceBuffer);
  if (sourceByteSize === 0) {
    throw new UploadRejectedError("The original file is required. Choose a smaller file and re-upload it.", 422);
  }
  if (sourceByteSize > MAX_PDF_BYTES) {
    throw new UploadRejectedError(`Document files must be ${Number((MAX_PDF_BYTES / (1024 * 1024)).toFixed(1))} MB or smaller.`, 413);
  }
  const buffer = Buffer.from(sourceBuffer);
  const detectedType = detectFileType(buffer);
  // Validate the actual signature, not the untrusted extension or client MIME.
  if (!detectedType) throw new UploadRejectedError("Only PDF, PNG, JPEG and WebP files are supported.", 415);
  const isPdf = detectedType === "pdf";
  const storageMime = isPdf ? "application/pdf" : `image/${detectedType}`;
  if (!isPdf && file.includeImages === false) {
    throw new UploadRejectedError("Enable vision OCR before uploading an image.", 422);
  }
  // The target subject must belong to the uploader.
  if (file.subjectId) await assertOwnedSubject(userId, file.subjectId);
  if ((file.extractedText ?? "").length > UPLOAD_LIMITS.maxExtractedChars) {
    throw new UploadRejectedError("The extracted document text is too large to process.", 413);
  }
  if (typeof file.pageCount === "number" && file.pageCount > UPLOAD_LIMITS.maxPages) {
    throw new UploadRejectedError(`Documents are limited to ${UPLOAD_LIMITS.maxPages} pages.`, 413);
  }
  // Page images used for Vision OCR: bounded count, allowed image types only, size-capped, signature-checked.
  const rawPageImages = Array.isArray(file.pageImages) ? file.pageImages : [];
  if (rawPageImages.length > UPLOAD_LIMITS.maxPageImages) {
    throw new UploadRejectedError("Too many page images were supplied.", 413);
  }
  for (const image of rawPageImages) {
    if (!parseImageDataUrl(image)) {
      throw new UploadRejectedError("A page image was too large or in an unsupported format.", 422);
    }
  }

  // Never store a generated stand-in instead of the student's original file.
  const bufferToStore = buffer;
  const reportedByteSize = bufferToStore.length;
  const extension = isPdf ? "pdf" : detectedType === "jpeg" ? "jpg" : detectedType;
  const storageName = `${safeName.replace(/\.[^.]+$/, "")}.${extension}`;

  const db = databaseOrThrow(await getDb());
  const stored = await storagePut(
    `private/student-documents/${userId}/${crypto.randomUUID()}-${storageName}`,
    bufferToStore,
    storageMime
  );

  const inserted = await db.insert(documents).values({
    userId,
    subjectId: file.subjectId ?? null,
    storageKey: stored.key,
    originalName: safeName,
    mimeType: storageMime,
    byteSize: reportedByteSize,
    status: "processing",
  });
  const documentId = Number(inserted[0].insertId);
  const job = await db.insert(documentJobs).values({
    documentId,
    userId,
    jobType: "extract",
    status: "running",
    attempts: 1,
  });
  const jobId = Number(job[0].insertId);

  try {
    const clientText = (file.extractedText || "").trim();
    let content = hasReadableDocumentText(clientText) ? clientText : "";
    let pageCount: number | null =
      typeof file.pageCount === "number" && file.pageCount > 0
        ? file.pageCount
        : null;

    // Strategy 1: Server-side pdfjs-dist with explicit Worker registration for Vercel Serverless
    if (isPdf) {
      try {
        const workerPath = "pdfjs-dist/legacy/build/pdf.worker.mjs";
        const pdfWorker = await import(/* @vite-ignore */ workerPath);
        (globalThis as any).pdfjsWorker = pdfWorker;

        const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
        const loadingTask = pdfjsLib.getDocument({
          data: new Uint8Array(buffer),
          useSystemFonts: true,
          disableFontFace: true,
          isEvalSupported: false,
          // Never execute embedded scripts or fetch remote resources referenced by the PDF.
          enableXfa: false,
          stopAtErrors: false,
          maxImageSize: 4 * 1024 * 1024,
        });
        // Hard processing budget: a malicious/huge PDF cannot hang the function.
        const budgetMs = UPLOAD_LIMITS.parseTimeoutMs;
        const extractedWithBudget = await withProcessingBudget(
          (async () => {
            const pdfDocument = await loadingTask.promise;
            if (pdfDocument.numPages > UPLOAD_LIMITS.maxPages) {
              throw new UploadRejectedError(`Documents are limited to ${UPLOAD_LIMITS.maxPages} pages.`, 413);
            }
            pageCount = pdfDocument.numPages || pageCount;
            const pageTexts: string[] = [];
            let collectedChars = 0;
            const maxPages = pdfDocument.numPages;
            for (let i = 1; i <= maxPages; i++) {
              const page = await pdfDocument.getPage(i);
              const textContent = await page.getTextContent();
              const pageStrings = textContent.items
                .map((item: any) => typeof item.str === "string" ? item.str + (item.hasEOL ? "\n" : " ") : "")
                .filter(Boolean);
              if (pageStrings.length > 0) {
                const pageText = `[Page ${i}]\n${pageStrings.join("")}`;
                collectedChars += pageText.length;
                pageTexts.push(pageText);
                if (collectedChars > UPLOAD_LIMITS.maxExtractedChars) throw new UploadRejectedError("Document text exceeds the extraction limit. Split the PDF into smaller sections.", 413);
              }
            }
            return pageTexts.join("\n\n").trim().slice(0, UPLOAD_LIMITS.maxExtractedChars);
          })(),
          budgetMs,
          "PDF text extraction"
        ).finally(async () => {
          try { await loadingTask.destroy(); } catch { /* ignore */ }
        });
        const extracted = extractedWithBudget;
        if (hasReadableDocumentText(extracted)) {
          content = extracted;
        }
      } catch (pdfjsErr) {
        if (pdfjsErr instanceof UploadRejectedError && pdfjsErr.status === 413) throw pdfjsErr;
        console.warn("[PDF.js Extraction Notice]:", pdfjsErr instanceof Error ? pdfjsErr.name : "unknown");
      }
    }

    // Strategy 2: Modern pdf-parse v2 (PDFParse class)
    if (!content && isPdf && buffer.subarray(0, 4).equals(Buffer.from("%PDF"))) {
      try {
        const pdfModule = (await import("pdf-parse")) as any;
        const PDFParseClass = pdfModule.PDFParse;
        if (typeof PDFParseClass === "function") {
          const parser = new PDFParseClass({ data: new Uint8Array(buffer) });
          const result = await withProcessingBudget<{ text: string; total: number }>(parser.getText(), UPLOAD_LIMITS.parseTimeoutMs, "PDF text extraction")
            .finally(async () => { try { await parser.destroy(); } catch { /* ignore */ } });
          if (result && hasReadableDocumentText(result.text)) {
            if (result.text.length > UPLOAD_LIMITS.maxExtractedChars || result.total > UPLOAD_LIMITS.maxPages) {
              throw new UploadRejectedError("Document exceeds extraction limits. Split it into smaller sections.", 413);
            }
            content = result.text.trim();
            pageCount = typeof result.total === "number" ? result.total : pageCount;
          }
        }
      } catch (parseErr) {
        if (parseErr instanceof UploadRejectedError && parseErr.status === 413) throw parseErr;
        console.warn("[PDF Parse v2 Notice]:", parseErr instanceof Error ? parseErr.name : "unknown");
      }
    }

    // Clean selectable text
    content = (content || "")
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, " ")
      .replace(/[^\S\n]+/g, " ")
      .trim();

    const includeImages = file.includeImages !== false;
    const originalImageUrl = !isPdf && buffer.length <= UPLOAD_LIMITS.maxPageImageBytes
      ? `data:${storageMime};base64,${buffer.toString("base64")}`
      : null;
    const pageImages = rawPageImages.length ? rawPageImages : originalImageUrl ? [originalImageUrl] : [];
    const hasPageImages = pageImages.length > 0;
    const alphanumericCount = (content.match(/[a-zA-Z0-9]/g) || []).length;

    // Strategy 4: AI Vision OCR & Diagram Analysis (runs when includeImages is enabled OR when selectable text is sparse/scanned)
    if (includeImages && (hasPageImages || alphanumericCount < 80)) {
      try {
        if (isPdf && alphanumericCount < 80 && (pageCount ?? 1) > 4) {
          throw new UploadRejectedError("Scanned PDFs longer than 4 pages must be split for reliable OCR.", 422);
        }
        const visualAnalysis = await extractVisualContentWithAI({
          userId,
          pageCount: pageCount ?? 1,
          fileName: safeName,
          pageImages,
          pdfBuffer: isPdf ? buffer : null,
          hasExistingText: alphanumericCount >= 80,
        });

        if (hasReadableDocumentText(visualAnalysis)) {
          if (alphanumericCount >= 80) {
            content = `${content}\n\n[Visual Diagrams, Figures & Slide Analysis]\n${visualAnalysis.trim()}`;
          } else {
            content = `[AI Vision OCR & Diagram Extraction — ${safeName}]\n${visualAnalysis.trim()}`;
          }
        }
      } catch (visionErr) {
        if (visionErr instanceof UploadRejectedError) throw visionErr;
        console.warn("[AI Vision OCR Notice]:", visionErr);
      }
    }

    // Never index PDF internals or fabricated placeholder text as a ready document.
    if (!hasReadableDocumentText(content)) {
      throw new UploadRejectedError(UNREADABLE_DOCUMENT_MESSAGE, 422);
    }
    if (content.length > UPLOAD_LIMITS.maxExtractedChars) {
      throw new UploadRejectedError("Document text exceeds the extraction limit. Split the document.", 413);
    }

    const chunks = textChunks(content);
    for (const [chunkIndex, chunk] of Array.from(chunks.entries())) {
      await db.insert(documentChunks).values({
        documentId,
        userId,
        chunkIndex,
        content: chunk,
        tokenCount: Math.ceil(chunk.length / 4),
        contentHash: crypto.createHash("sha256").update(chunk).digest("hex"),
      });
    }

    await db
      .update(documents)
      .set({
        status: "ready",
        extractedText: content,
        pageCount: pageCount ?? 1,
        processedAt: new Date(),
      })
      .where(and(eq(documents.id, documentId), eq(documents.userId, userId)));

    await db
      .update(documentJobs)
      .set({ status: "complete", completedAt: new Date() })
      .where(eq(documentJobs.id, jobId));
  } catch (error) {
    // Store a generic, safe reason (never raw parser/provider error text).
    const reason =
      error instanceof UploadRejectedError ? error.message.slice(0, 200) : "Text extraction failed for this document.";
    console.warn("[Document] extraction failed:", error instanceof Error ? error.name : "unknown");
    await db
      .update(documents)
      .set({ status: "failed", failureReason: reason })
      .where(and(eq(documents.id, documentId), eq(documents.userId, userId)));
    await db
      .update(documentJobs)
      .set({ status: "failed", errorMessage: reason, completedAt: new Date() })
      .where(eq(documentJobs.id, jobId));
  }

  const created = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.userId, userId)))
    .limit(1);
  return created[0]!;
}

export async function listPrivateDocuments(userId: number, subjectId?: number | null) {
  const db = databaseOrThrow(await getDb());
  const conditions = [eq(documents.userId, userId), eq(documents.status, "ready")];
  if (typeof subjectId === "number" && subjectId > 0) {
    conditions.push(eq(documents.subjectId, subjectId));
  }
  return db
    .select()
    .from(documents)
    .where(and(...conditions))
    .orderBy(desc(documents.createdAt));
}

export async function updateDocumentSubject(
  userId: number,
  documentId: number,
  subjectId: number | null
) {
  const db = databaseOrThrow(await getDb());
  // The target subject must belong to the same user (prevents attaching a document to another user's subject).
  if (subjectId && subjectId > 0) await assertOwnedSubject(userId, subjectId);
  await db
    .update(documents)
    .set({ subjectId: subjectId && subjectId > 0 ? subjectId : null })
    .where(and(eq(documents.id, documentId), eq(documents.userId, userId)));
  const updated = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.userId, userId)))
    .limit(1);
  if (!updated[0]) throw new Error("Document not found.");
  return updated[0];
}

export async function deletePrivateDocument(userId: number, documentId: number) {
  const db = databaseOrThrow(await getDb());
  const owned = await db
    .select({ id: documents.id, storageKey: documents.storageKey })
    .from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.userId, userId)))
    .limit(1);
  if (!owned[0]) throw new Error("Document not found.");
  await db
    .delete(documents)
    .where(and(eq(documents.id, documentId), eq(documents.userId, userId)));
  // Remove the stored object too so deleted private files cannot be retrieved later.
  if (owned[0].storageKey) await storageRemove(owned[0].storageKey);
  return { success: true };
}

export async function getPrivateDocumentDownload(userId: number, documentId: number) {
  const db = databaseOrThrow(await getDb());
  const record = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, documentId),
        eq(documents.userId, userId),
        eq(documents.status, "ready")
      )
    )
    .limit(1);
  if (!record[0]) throw new Error("Document not found.");
  return storageGetSignedUrl(record[0].storageKey);
}
