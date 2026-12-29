import { getSupabaseAccessToken } from "./supabase";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { MAX_SERVERLESS_UPLOAD_BYTES, MAX_SERVERLESS_JSON_BYTES } from "@shared/documentIntegrity";

const VISION_SETTING_KEY = "studentgpt_pdf_vision_enabled";

export function getPdfVisionSetting(): boolean {
  if (typeof window === "undefined") return true;
  const saved = window.localStorage.getItem(VISION_SETTING_KEY);
  if (saved === null) return true; // Enabled by default
  return saved === "true";
}

export function setPdfVisionSetting(enabled: boolean): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(VISION_SETTING_KEY, enabled ? "true" : "false");
}

export function isSupportedDocumentFile(file: File): boolean {
  const name = file.name.toLowerCase();
  const mime = (file.type || "").toLowerCase();
  return (
    mime === "application/pdf" ||
    name.endsWith(".pdf") ||
    ["image/png", "image/jpeg", "image/webp"].includes(mime) ||
    name.endsWith(".png") ||
    name.endsWith(".jpg") ||
    name.endsWith(".jpeg") ||
    name.endsWith(".webp")
  );
}

/**
 * Converts an image File into a compressed JPEG data URL using HTML5 Canvas.
 */
async function imageFileToDataUrl(file: File, maxDim = 1400): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image file"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Could not decode image"));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(reader.result as string);
          return;
        }
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Extracts selectable text AND renders key page snapshots (for scanned PDFs & PDFs with images/diagrams)
 * directly in the browser using pdfjs-dist + HTML5 Canvas.
 */
export async function extractPdfInBrowser(
  file: File,
  includeImages: boolean
): Promise<{
  extractedText: string;
  pageImages: string[];
  pageCount: number;
}> {
  const isImage =
    file.type.startsWith("image/") ||
    /\.(png|jpe?g|webp)$/i.test(file.name);

  if (isImage) {
    if (!includeImages) throw new Error("Enable vision OCR before uploading an image.");
    try {
      const dataUrl = await imageFileToDataUrl(file, 1400);
      return {
        extractedText: "",
        pageImages: [dataUrl],
        pageCount: 1,
      };
    } catch {
      return { extractedText: "", pageImages: [], pageCount: 1 };
    }
  }

  try {
    const pdfjsLib: any = await import("pdfjs-dist");
    pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    const arrayBuffer = await file.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(arrayBuffer), useSystemFonts: true,
      isEvalSupported: false, enableXfa: false, maxImageSize: 4 * 1024 * 1024,
    });
    const pdfDocument = await loadingTask.promise;
    try {
    const numPages: number = pdfDocument.numPages || 1;
    const pageTexts: string[] = [];
    let collectedChars = 0;
    const pageImages: string[] = [];

    if (numPages > 500) throw new Error("Documents are limited to 500 pages. Split the PDF.");
    const maxTextPages = numPages;
    const maxImagePages = Math.min(numPages, 4);

    for (let i = 1; i <= maxTextPages; i++) {
      try {
        const page = await pdfDocument.getPage(i);
        const textContent = await page.getTextContent();
        const strings = (textContent.items || [])
          .map((item: any) => (typeof item.str === "string" ? item.str : ""))
          .filter(Boolean);
        const pageText = strings.join(" ").replace(/\s+/g, " ").trim();
        if (pageText.length > 0) {
          collectedChars += pageText.length;
          if (collectedChars > 1_500_000) return { extractedText: "", pageImages: [], pageCount: numPages };
          pageTexts.push(`[Page ${i}]\n${pageText}`);
        }

        // Render page to canvas if Vision/Image mode is enabled (or if page is scanned with < 40 chars)
        const shouldRenderPage =
          includeImages && pageImages.length < 4 &&
          (i <= maxImagePages || pageText.length < 40);

        if (shouldRenderPage && typeof document !== "undefined") {
          try {
            const baseViewport = page.getViewport({ scale: 1 });
            const targetScale = Math.min(
              1.5,
              1100 / Math.max(baseViewport.width || 600, baseViewport.height || 800)
            );
            const viewport = page.getViewport({ scale: Math.max(0.75, targetScale) });
            const canvas = document.createElement("canvas");
            canvas.width = Math.round(viewport.width);
            canvas.height = Math.round(viewport.height);
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.fillStyle = "#FFFFFF";
              ctx.fillRect(0, 0, canvas.width, canvas.height);
              await page.render({ canvasContext: ctx, viewport }).promise;
              const jpegUrl = canvas.toDataURL("image/jpeg", 0.72);
              if (jpegUrl && jpegUrl.startsWith("data:image/")) {
                pageImages.push(jpegUrl);
              }
            }
          } catch {
            // Ignore canvas render failure on individual page
          }
        }
      } catch {
        // Ignore individual page error
      }
    }

    return {
      extractedText: pageTexts.join("\n\n").trim(),
      pageImages,
      pageCount: numPages,
    };
    } finally {
      await loadingTask.destroy();
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("500 pages")) throw err;
    console.warn("[Browser PDF Pre-Extraction Notice]:", err instanceof Error ? err.name : "unknown");
    return {
      extractedText: "",
      pageImages: [],
      pageCount: 0,
    };
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export interface UploadDocumentOptions {
  file: File;
  subjectId?: number | null;
  includeImages?: boolean;
  onStatus?: (stage: string) => void;
}

export interface UploadedDocumentRecord {
  id: number;
  status: string;
  originalName: string;
  subjectId?: number | null;
  failureReason?: string | null;
  pageCount?: number | null;
}

/**
 * Uploads a PDF (with or without images/scanned pages) or an Image file to /api/documents/upload.
 * Performs bounded client-side extraction and always sends the original bytes.
 * Oversized payloads are rejected rather than silently replacing the file.
 */
export async function uploadStudyDocument({
  file,
  subjectId,
  includeImages = getPdfVisionSetting(),
  onStatus,
}: UploadDocumentOptions): Promise<UploadedDocumentRecord> {
  if (!isSupportedDocumentFile(file)) {
    throw new Error("Please select a PDF file (.pdf) or lecture image (.png, .jpg, .webp).");
  }

  if (file.size > MAX_SERVERLESS_UPLOAD_BYTES) {
    throw new Error("Files must be 2.4 MB or smaller. Split large PDFs into smaller files to preserve the original.");
  }

  const token = getSupabaseAccessToken();
  if (!token) {
    throw new Error("Your session is not active. Please sign in again.");
  }

  onStatus?.(
    includeImages
      ? "Scanning text, images & diagrams…"
      : "Extracting document text…"
  );

  const { extractedText, pageImages, pageCount } = await extractPdfInBrowser(
    file,
    includeImages
  );

  // The original bytes must always arrive; never silently substitute a placeholder.
  const fileBase64 = arrayBufferToBase64(await file.arrayBuffer());
  const payload = {
    fileName: file.name, mimeType: file.type || "application/pdf", byteSize: file.size,
    subjectId: subjectId && subjectId > 0 ? subjectId : null, includeImages,
    extractedText: extractedText.length <= 1_500_000 ? extractedText : "",
    pageImages: includeImages ? pageImages.slice(0, 4) : [] as string[],
    pageCount: pageCount > 0 ? pageCount : null, fileBase64,
  };
  // Vercel rejects oversized JSON before our API sees it. Keep original bytes; trim optional snapshots.
  while (new Blob([JSON.stringify(payload)]).size > MAX_SERVERLESS_JSON_BYTES && payload.pageImages.length > 0) payload.pageImages.pop();
  if (new Blob([JSON.stringify(payload)]).size > MAX_SERVERLESS_JSON_BYTES) payload.extractedText = "";
  if (new Blob([JSON.stringify(payload)]).size > MAX_SERVERLESS_JSON_BYTES) throw new Error("The file payload is too large. Split the original into smaller files.");
  onStatus?.(
    includeImages && pageImages.length > 0
      ? "Analyzing PDF visuals & indexing…"
      : "Uploading & indexing document…"
  );

  const response = await fetch("/api/documents/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-File-Name": encodeURIComponent(file.name),
      ...(subjectId && subjectId > 0 ? { "X-Subject-Id": String(subjectId) } : {}),
    },
    body: JSON.stringify(payload),
  });

  let body: {
    error?: string;
    document?: UploadedDocumentRecord;
  } = {};

  try {
    const text = await response.text();
    body = JSON.parse(text);
  } catch {
    if (response.status === 413) {
      throw new Error("File payload was too large. Try disabling high-res image snapshots or using a smaller file.");
    }
    if (!response.ok) {
      throw new Error(`Upload error (${response.status}: ${response.statusText || "Request failed"}).`);
    }
  }

  if (!response.ok || body.error || !body.document || body.document.status === "failed") {
    throw new Error(
      body.error ||
        body.document?.failureReason ||
        "Upload failed: unable to process document."
    );
  }

  return body.document;
}

