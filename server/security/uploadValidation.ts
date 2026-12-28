import { MAX_SERVERLESS_JSON_BYTES, MAX_SERVERLESS_UPLOAD_BYTES } from "../../shared/documentIntegrity";
/**
 * Upload hardening helpers: real file-signature detection, filename sanitising and bounded image data URLs.
 * Limits are env-configurable. NOTE: Vercel serverless functions reject request bodies above ~4.5 MB at the
 * platform level, so the effective cap on Vercel is lower than the self-hosted defaults below.
 */

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

export const UPLOAD_LIMITS = {
  get maxPdfBytes() {
    const configured = envInt("UPLOAD_MAX_PDF_MB", 25) * 1024 * 1024;
    return process.env.VERCEL ? Math.min(configured, MAX_SERVERLESS_UPLOAD_BYTES) : configured;
  },
  /** Body limit for the JSON upload variant (extracted text + page images + optional base64 PDF). */
  get maxJsonBytes() {
    const configured = envInt("UPLOAD_MAX_JSON_MB", 6) * 1024 * 1024;
    return process.env.VERCEL ? Math.min(configured, MAX_SERVERLESS_JSON_BYTES) : configured;
  },
  get maxExtractedChars() {
    return envInt("UPLOAD_MAX_EXTRACTED_CHARS", 1_500_000);
  },
  get maxPages() {
    return envInt("UPLOAD_MAX_PAGES", 500);
  },
  get maxPageImages() {
    return envInt("UPLOAD_MAX_PAGE_IMAGES", 4);
  },
  get maxPageImageBytes() {
    return envInt("UPLOAD_MAX_PAGE_IMAGE_KB", 1500) * 1024;
  },
  get parseTimeoutMs() {
    return envInt("UPLOAD_PARSE_TIMEOUT_MS", 25_000);
  },
};

export type DetectedFileType = "pdf" | "png" | "jpeg" | "webp";

/** Detects the real file type from magic bytes (never from the extension or client-provided MIME). */
export function detectFileType(buffer: Buffer | Uint8Array | null | undefined): DetectedFileType | null {
  if (!buffer || buffer.length < 12) return null;
  const b = buffer;
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return "pdf";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
  return null;
}

/** Strips directory parts, control characters and unsafe symbols; prevents path traversal via filenames. */
export function sanitizeFileName(name: unknown, fallback = "study-document.pdf"): string {
  const raw = typeof name === "string" ? name : "";
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .normalize("NFKD")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^a-zA-Z0-9._ -]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.\s-]+/, "")
    .replace(/\s+/g, "_")
    .slice(-120);
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Estimated decoded size of a base64 string without decoding it (guards memory before Buffer.from). */
export function base64DecodedSize(b64: string): number {
  const clean = b64.length;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((clean * 3) / 4) - padding;
}

const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

/** Validates a `data:image/...;base64,` URL: allowed MIME only, bounded size, signature must match the MIME. */
export function parseImageDataUrl(
  dataUrl: unknown,
  maxBytes: number = UPLOAD_LIMITS.maxPageImageBytes
): { mime: string; base64: string; bytes: number } | null {
  if (typeof dataUrl !== "string" || dataUrl.length > Math.ceil((maxBytes * 4) / 3) + 64) return null;
  const match = IMAGE_DATA_URL.exec(dataUrl);
  if (!match) return null;
  const [, mime, base64] = match;
  const bytes = base64DecodedSize(base64);
  if (bytes <= 0 || bytes > maxBytes) return null;
  const head = Buffer.from(base64.slice(0, 32), "base64");
  const headPadded = Buffer.concat([head, Buffer.alloc(12)]);
  const detected = detectFileType(headPadded);
  const expected = mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpeg" : "webp";
  if (detected !== expected) return null;
  return { mime, base64, bytes };
}

export class UploadRejectedError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "UploadRejectedError";
    this.status = status;
  }
}

/** Races a promise against a processing budget so a malicious PDF cannot hang the function. */
export async function withProcessingBudget<T>(work: Promise<T>, ms: number, label = "Document processing"): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UploadRejectedError(`${label} took too long and was stopped.`, 422)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

