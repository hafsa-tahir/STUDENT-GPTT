import type { NextFunction, Request, Response } from "express";
import { logSecurityEvent } from "./errors";

/** The production StudentGPT website. The Android app loads this origin via capacitor.config.json `server.url`. */
export const PRODUCTION_ORIGIN = "https://student-gptt.vercel.app";

const DEV_ORIGINS = [
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:5173",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:5173",
];

export const ALLOWED_METHODS = "GET, POST, OPTIONS";
export const ALLOWED_HEADERS = "Content-Type, Authorization, x-file-name, x-subject-id, trpc-accept";

/**
 * Strict, environment-aware origin allowlist.
 * - Production origin is always allowed.
 * - `ALLOWED_ORIGINS` (comma separated) adds explicit origins. `*` and `null` are ignored on purpose.
 * - Development origins are only added outside production.
 */
export function getAllowedOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const allowed = new Set<string>([PRODUCTION_ORIGIN]);
  const configured = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map(origin => origin.trim())
    .filter(Boolean);
  for (const origin of configured) {
    if (origin === "*" || origin.toLowerCase() === "null") continue;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "capacitor:") {
        allowed.add(parsed.origin === "null" ? `${parsed.protocol}//${parsed.host}` : parsed.origin);
      }
    } catch {
      // ignore malformed entry
    }
  }
  if (env.NODE_ENV !== "production" && !env.VERCEL) {
    for (const origin of DEV_ORIGINS) allowed.add(origin);
  }
  return allowed;
}

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

/** Evaluates whether a browser Origin may call this API. `Origin: null` is never allowed. */
export function isOriginAllowed(origin: string, requestHost: string | undefined, allowed: Set<string>): boolean {
  if (!origin || origin.toLowerCase() === "null") return false;
  if (allowed.has(origin)) return true;
  // Same-origin requests (e.g. a Vercel preview serving its own frontend) always carry our own Host.
  const host = originHost(origin);
  return Boolean(host && requestHost && host === requestHost && origin.startsWith("https://"));
}

export function corsMiddleware(env: NodeJS.ProcessEnv = process.env) {
  const allowed = getAllowedOrigins(env);
  return (req: Request, res: Response, next: NextFunction) => {
    res.vary("Origin");
    const origin = req.headers.origin;
    if (!origin) {
      return next();
    }
    if (!isOriginAllowed(origin, req.headers.host, allowed)) {
      logSecurityEvent("cors_rejected", { origin: origin.slice(0, 120), method: req.method, path: req.path });
      if (req.method === "OPTIONS") return res.status(403).end();
      return res.status(403).json({ error: "This origin is not allowed." });
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", ALLOWED_METHODS);
    res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
    res.setHeader("Access-Control-Max-Age", "600");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  };
}

/**
 * Frontend Content-Security-Policy. Shipped as Report-Only first (see SECURITY_CONFIGURATION.md) because it
 * must be verified against KaTeX, PDF.js (CDN worker), Supabase Auth and Vite output before enforcing.
 */
export const FRONTEND_CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdnjs.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: data:",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://cdnjs.cloudflare.com",
  "worker-src 'self' blob: https://cdnjs.cloudflare.com",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
export const PERMISSIONS_POLICY = "camera=(), geolocation=(), payment=(), usb=(), microphone=(self)";

export function securityHeadersMiddleware(env: NodeJS.ProcessEnv = process.env) {
  const production = env.NODE_ENV === "production" || Boolean(env.VERCEL);
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", PERMISSIONS_POLICY);
    res.setHeader("X-Frame-Options", "DENY");
    if (production) {
      res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
    }
    const path = req.path || req.url || "";
    if (/^\/(?:api|trpc|\.netlify|manus-storage)(?:\/|$)/.test(path) || path === "/health") {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy", API_CSP);
    } else {
      res.setHeader("Content-Security-Policy-Report-Only", FRONTEND_CSP);
    }
    next();
  };
}

