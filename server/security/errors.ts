import crypto from "node:crypto";

/**
 * Centralised, production-safe error handling and security logging.
 * - Unexpected/internal failures never leak SQL, paths, stack traces or provider responses.
 * - Plain user-facing validation messages (e.g. "Document not found.") are preserved.
 */

export const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

const UNSAFE_MESSAGE_PATTERN = new RegExp(
  [
    "\\bsql\\b",
    "mysql",
    "drizzle",
    "ECONN\\w*",
    "ENOTFOUND",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "getaddrinfo",
    "socket hang up",
    "\\bat\\s+[\\w.<>$]+\\s*\\(",
    "node_modules",
    "[A-Za-z]:\\\\",
    "\\/(?:app|var|usr|home|tmp|opt|root|etc)\\/",
    "bearer",
    "authorization",
    "api[_ -]?key",
    "secret",
    "password",
    "service[_ -]?role",
    "supabase",
    "postgres",
    "\\bjwt\\b",
    "access token",
    "refresh token",
    "failed query",
    "params:",
    "insert into",
    "select .+ from",
    "cannot read propert",
    "is not a function",
    "json at position",
    "undefined",
    "\\[object",
    "https?:\\/\\/",
  ].join("|"),
  "i"
);

/** True when a message is short, single-line and free of internal details. */
export function isSafeUserMessage(message: unknown): message is string {
  if (typeof message !== "string") return false;
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > 240) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  return !UNSAFE_MESSAGE_PATTERN.test(trimmed);
}

function isProductionEnv(): boolean {
  return process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
}

/**
 * Returns a message that is safe to send to a client.
 * In production only vetted messages pass through; everything else becomes the fallback.
 */
export function safeErrorMessage(
  error: unknown,
  fallback: string = GENERIC_ERROR_MESSAGE,
  options: { production?: boolean } = {}
): string {
  const production = options.production ?? isProductionEnv();
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!production) return message || fallback;
  return isSafeUserMessage(message) ? message.trim() : fallback;
}

export function newRequestId(): string {
  return crypto.randomUUID();
}

const SENSITIVE_KEY = /token|authorization|password|secret|api[-_]?key|cookie|bearer|credential|service[-_]?role|jwt|prompt|content|text|body|document|email/i;
const SECRET_VALUE = /(AIza[\w-]{16,}|gsk_[\w]{16,}|sk-or-[\w-]{16,}|sk-[\w-]{20,}|hf_[\w]{20,}|eyJ[\w-]{10,}\.[\w-]{5,}\.[\w-]*)/g;
const URL_CREDENTIALS = /\/\/[^/\s:@]+:[^@\s]+@/g;

export function redactString(value: string): string {
  return value.replace(SECRET_VALUE, "[REDACTED]").replace(URL_CREDENTIALS, "//[REDACTED]@").slice(0, 300);
}

/** Deeply redacts sensitive keys/values so logs never contain tokens, prompts or document text. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[TRUNCATED]";
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(item => redact(item, depth + 1));
  if (value instanceof Error) return redactString(value.message);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redact(val, depth + 1);
    }
    return out;
  }
  return String(value);
}

export type SecurityEvent =
  | "auth_failed"
  | "rate_limited"
  | "unauthorized_access"
  | "upload_rejected"
  | "url_blocked"
  | "cors_rejected"
  | "suspicious_activity"
  | "admin_action"
  | "storage_denied"
  | "internal_error"
  | "rate_limit_backend_error";

/** Structured security log line. Never pass raw tokens, prompts or document text. */
export function logSecurityEvent(event: SecurityEvent, details: Record<string, unknown> = {}): void {
  try {
    const line = JSON.stringify({ level: "security", event, ts: new Date().toISOString(), ...(redact(details) as Record<string, unknown>) });
    if (process.env.NODE_ENV === "test" && !process.env.SECURITY_LOG_IN_TESTS) return;
    console.warn(line);
  } catch {
    // logging must never break a request
  }
}

/** Logs an internal error with redaction and returns the correlation id used in the response. */
export function logInternalError(error: unknown, context: { requestId?: string; where?: string } = {}): string {
  const requestId = context.requestId ?? newRequestId();
  logSecurityEvent("internal_error", {
    requestId,
    where: context.where,
    name: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error),
  });
  return requestId;
}
