import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createClient } from "@supabase/supabase-js";
import { ENV } from "./_core/env";

/**
 * Private file storage.
 * - Student documents and research exports live in a PRIVATE Supabase bucket (see security/SECURITY_CONFIGURATION.md).
 * - Download access is only ever granted through short-lived signed URLs, after an ownership check by the caller.
 * - Object keys are validated and must be user-scoped; path traversal is rejected.
 * - In production there is NO silent fallback to ephemeral local disk: if persistent private storage is
 *   unavailable the operation fails with a controlled error.
 */

export const SUPABASE_STORAGE_BUCKET = process.env.SUPABASE_STORAGE_BUCKET || "studentgpt-storage";
export const SIGNED_URL_TTL_SECONDS = 60;
const DEFAULT_SUPABASE_URL = "";
const DEFAULT_SUPABASE_SERVICE_ROLE_KEY = "";

export class StorageUnavailableError extends Error {
  constructor() {
    super("File storage is temporarily unavailable. Please try again later.");
    this.name = "StorageUnavailableError";
  }
}

export class StorageAccessError extends Error {
  constructor() {
    super("File not found.");
    this.name = "StorageAccessError";
  }
}

let supabaseStorageClient: ReturnType<typeof createClient> | null = null;
export function getStorageSupabase() {
  if (!supabaseStorageClient) {
    const url = process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || DEFAULT_SUPABASE_SERVICE_ROLE_KEY;
    if (url && serviceRoleKey) {
      supabaseStorageClient = createClient(url, serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    }
  }
  return supabaseStorageClient;
}

function isProductionRuntime(): boolean {
  return Boolean(ENV.isProduction || process.env.VERCEL || process.env.LAMBDA_TASK_ROOT || process.env.NETLIFY);
}

export function getLocalUploadsDir(): string {
  return path.resolve(process.cwd(), "uploads");
}

/* ------------------------------ key validation ------------------------------ */

const ALLOWED_PREFIXES = ["private/student-documents/", "users/"];
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9/_.\-]{0,299}$/;

/** Rejects traversal, absolute paths, odd characters and anything outside the approved user-scoped prefixes. */
export function assertSafeStorageKey(rawKey: string): string {
  const key = typeof rawKey === "string" ? rawKey.replace(/^\/+/, "") : "";
  if (!SAFE_KEY.test(key)) throw new StorageAccessError();
  const segments = key.split("/");
  if (segments.some(segment => segment === "" || segment === "." || segment === ".." || segment.startsWith("."))) {
    throw new StorageAccessError();
  }
  if (!ALLOWED_PREFIXES.some(prefix => key.startsWith(prefix))) throw new StorageAccessError();
  return key;
}

/** Returns the numeric owner id encoded in a user-scoped key, or null. */
export function storageKeyOwnerId(key: string): number | null {
  const match = /^(?:private\/student-documents|users)\/(\d+)\//.exec(key);
  return match ? Number(match[1]) : null;
}

export function assertKeyOwnedByUser(rawKey: string, userId: number): string {
  const key = assertSafeStorageKey(rawKey);
  if (storageKeyOwnerId(key) !== userId) throw new StorageAccessError();
  return key;
}

function appendHashSuffix(relKey: string): string {
  const hash = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const lastDot = relKey.lastIndexOf(".");
  if (lastDot === -1) return `${relKey}_${hash}`;
  return `${relKey.slice(0, lastDot)}_${hash}${relKey.slice(lastDot)}`;
}

/** In-app, authenticated proxy path for a stored object (never a public URL). */
function proxyPath(key: string): string {
  return `/manus-storage/${key}`;
}

/* --------------------------------- operations -------------------------------- */

export async function storagePut(
  relKey: string,
  data: Buffer | Uint8Array | string,
  contentType = "application/octet-stream",
): Promise<{ key: string; url: string }> {
  const key = appendHashSuffix(assertSafeStorageKey(relKey));
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);

  // 1. Primary: private Supabase bucket. upsert:false so an existing object can never be replaced.
  const supabase = getStorageSupabase();
  if (supabase) {
    try {
      const { data: uploadData, error: uploadErr } = await supabase.storage
        .from(SUPABASE_STORAGE_BUCKET)
        .upload(key, buffer, { contentType, upsert: false });
      if (!uploadErr && uploadData) return { key, url: proxyPath(key) };
      console.warn("[Storage] Supabase upload failed:", uploadErr?.message?.slice(0, 120));
    } catch (err) {
      console.warn("[Storage] Supabase upload error:", err instanceof Error ? err.message.slice(0, 120) : "unknown");
    }
  }

  // 2. Secondary: Forge presigned storage, only if explicitly configured.
  if (ENV.forgeApiUrl && ENV.forgeApiKey) {
    try {
      const presignUrl = new URL("v1/storage/presign/put", ENV.forgeApiUrl.replace(/\/+$/, "") + "/");
      presignUrl.searchParams.set("path", key);
      const presignResp = await fetch(presignUrl, { headers: { Authorization: `Bearer ${ENV.forgeApiKey}` }, signal: AbortSignal.timeout(10000) });
      if (presignResp.ok) {
        const { url: s3Url } = (await presignResp.json()) as { url: string };
        if (s3Url) {
          const uploadResp = await fetch(s3Url, { method: "PUT", headers: { "Content-Type": contentType }, body: buffer, signal: AbortSignal.timeout(20000) });
          if (uploadResp.ok) return { key, url: proxyPath(key) };
        }
      }
    } catch {
      // fall through
    }
  }

  // 3. Local disk is for development only. Never silently store sensitive files on ephemeral production disk.
  if (isProductionRuntime()) throw new StorageUnavailableError();
  const filePath = path.join(getLocalUploadsDir(), key);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buffer, { flag: "wx" });
  return { key, url: proxyPath(key) };
}

/** Returns the authenticated in-app path for a key (no public URL is ever produced). */
export async function storageGet(relKey: string): Promise<{ key: string; url: string }> {
  const key = assertSafeStorageKey(relKey);
  return { key, url: proxyPath(key) };
}

/**
 * Generates a genuinely private, short-lived signed URL. The CALLER must verify ownership first.
 * Never falls back to a public URL.
 */
export async function storageGetSignedUrl(relKey: string, expiresInSeconds = SIGNED_URL_TTL_SECONDS): Promise<string> {
  const key = assertSafeStorageKey(relKey);
  const ttl = Math.min(Math.max(Math.floor(expiresInSeconds), 10), 600);

  const supabase = getStorageSupabase();
  if (supabase) {
    try {
      const { data, error } = await supabase.storage.from(SUPABASE_STORAGE_BUCKET).createSignedUrl(key, ttl);
      if (!error && data?.signedUrl) return data.signedUrl;
    } catch {
      // fall through
    }
  }

  if (ENV.forgeApiUrl && ENV.forgeApiKey) {
    try {
      const getUrl = new URL("v1/storage/presign/get", ENV.forgeApiUrl.replace(/\/+$/, "") + "/");
      getUrl.searchParams.set("path", key);
      const resp = await fetch(getUrl, { headers: { Authorization: `Bearer ${ENV.forgeApiKey}` }, signal: AbortSignal.timeout(10000) });
      if (resp.ok) {
        const { url } = (await resp.json()) as { url: string };
        if (url) return url;
      }
    } catch {
      // fall through
    }
  }

  if (isProductionRuntime()) throw new StorageUnavailableError();
  return proxyPath(key);
}

/** Best-effort removal of a stored object (used when a document is deleted). */
export async function storageRemove(relKey: string): Promise<void> {
  try {
    const key = assertSafeStorageKey(relKey);
    const supabase = getStorageSupabase();
    if (supabase) {
      await supabase.storage.from(SUPABASE_STORAGE_BUCKET).remove([key]);
    } else if (!isProductionRuntime()) {
      const filePath = path.join(getLocalUploadsDir(), key);
      if (filePath.startsWith(getLocalUploadsDir() + path.sep) && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
  } catch (err) {
    console.warn("[Storage] Remove failed:", err instanceof Error ? err.message.slice(0, 120) : "unknown");
  }
}

/** Diagnostic: reports whether the configured bucket is public (it must be private). Does not change anything. */
export async function inspectBucketVisibility(): Promise<{ checked: boolean; isPublic?: boolean }> {
  const supabase = getStorageSupabase();
  if (!supabase) return { checked: false };
  const { data, error } = await supabase.storage.getBucket(SUPABASE_STORAGE_BUCKET);
  if (error || !data) return { checked: false };
  return { checked: true, isPublic: Boolean((data as { public?: boolean }).public) };
}

// Referenced for dev cleanup helpers/tests.
export const __localTmpDir = path.join(os.tmpdir(), "studentgpt-uploads");
