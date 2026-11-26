// Polyfill WebSocket in Node environments (Node < 22 or serverless) so @supabase/realtime-js never throws
if (typeof globalThis.WebSocket === "undefined") {
  class NodeWebSocketStub {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly readyState = 3;
    constructor() {}
    close() {}
    send() {}
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true; }
  }
  (globalThis as any).WebSocket = NodeWebSocketStub;
}

import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import { createClient } from "@supabase/supabase-js";
import type { User } from "../../drizzle/schema";
import { getUserByOpenId, upsertUser } from "../db";
import { logSecurityEvent } from "../security/errors";
import { checkRateLimit, getClientIp } from "../security/rateLimit";

export type TrpcContext = {
  req: CreateExpressContextOptions["req"];
  res: CreateExpressContextOptions["res"];
  user: User | null;
  /** Internal-only reason; never sent to clients. */
  authFailureReason?: string;
  requestId?: string;
};

let supabaseAdmin: ReturnType<typeof createClient> | null = null;

const DEFAULT_SUPABASE_URL = "";
const DEFAULT_SUPABASE_SERVICE_ROLE_KEY = "";

/** A user row is only re-written when it is stale or its email changed (avoids a DB write on every request). */
const USER_SYNC_INTERVAL_MS = 10 * 60 * 1000;
/** Max token length accepted before any network call is made. */
const MAX_TOKEN_LENGTH = 4096;
/** Per-instance short-circuit for IPs that exceeded the failed-auth limit. */
const blockedIps = new Map<string, number>();

function getSupabaseAdmin() {
  const url = process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || DEFAULT_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) return null; // fail closed: no configuration => nobody is authenticated
  if (!supabaseAdmin) {
    supabaseAdmin = createClient(url, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      realtime: {
        transport: (globalThis as any).WebSocket,
      },
    });
  }
  return supabaseAdmin;
}

/** Cheap structural JWT check (3 base64url segments) so garbage tokens never trigger an outbound call. */
export function looksLikeJwt(token: string): boolean {
  if (token.length < 20 || token.length > MAX_TOKEN_LENGTH) return false;
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(token);
}

async function recordAuthFailure(req: CreateExpressContextOptions["req"], category: string) {
  const ip = getClientIp(req as any);
  logSecurityEvent("auth_failed", { category, ip, path: (req.url || "").split("?")[0].slice(0, 80) });
  try {
    const result = await checkRateLimit({ policy: "auth", identity: `ip:${ip}` });
    if (!result.allowed) blockedIps.set(ip, Date.now() + result.retryAfterSec * 1000);
  } catch {
    // limiter problems must not turn into an auth bypass; the request is already rejected
  }
}

export async function authenticateSupabaseRequest(
  req: CreateExpressContextOptions["req"],
  failureHolder?: { reason?: string }
): Promise<User | null> {
  const authorization = req.headers.authorization;

  if (!authorization || !authorization.startsWith("Bearer ")) {
    if (failureHolder) failureHolder.reason = "missing_token";
    return null;
  }

  const token = authorization.slice("Bearer ".length).trim();
  if (!token) {
    if (failureHolder) failureHolder.reason = "empty_token";
    return null;
  }

  const ip = getClientIp(req as any);
  const blockedUntil = blockedIps.get(ip);
  if (blockedUntil && blockedUntil > Date.now()) {
    if (failureHolder) failureHolder.reason = "temporarily_blocked";
    return null;
  }
  if (blockedUntil) blockedIps.delete(ip);

  if (!looksLikeJwt(token)) {
    if (failureHolder) failureHolder.reason = "malformed_token";
    await recordAuthFailure(req, "malformed_token");
    return null;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    if (failureHolder) failureHolder.reason = "auth_not_configured";
    return null;
  }

  // Server-side validation: Supabase verifies signature, issuer, audience, expiry and revocation.
  let data: Awaited<ReturnType<typeof supabase.auth.getUser>>["data"];
  try {
    const result = await supabase.auth.getUser(token);
    if (result.error || !result.data.user) {
      if (failureHolder) failureHolder.reason = "invalid_token";
      await recordAuthFailure(req, "invalid_token");
      return null;
    }
    data = result.data;
  } catch {
    if (failureHolder) failureHolder.reason = "auth_provider_unavailable";
    return null;
  }

  const authUser = data.user!;
  const externalId = `supabase:${authUser.id}`;
  const displayName = typeof authUser.user_metadata?.full_name === "string"
    ? authUser.user_metadata.full_name
    : typeof authUser.user_metadata?.name === "string"
      ? authUser.user_metadata.name
      : null;
  const email = authUser.email ?? null;

  // Identity comes ONLY from the verified token. The role is never taken from the client or token metadata.
  try {
    const existing = await getUserByOpenId(externalId);
    const fresh =
      existing &&
      (existing.email ?? null) === email &&
      Date.now() - new Date(existing.lastSignedIn).getTime() < USER_SYNC_INTERVAL_MS;
    if (existing && fresh) return existing;

    await upsertUser({
      openId: externalId,
      email,
      // Do not overwrite a stored display name with null when metadata has none.
      name: displayName ?? existing?.name ?? undefined,
      loginMethod: "supabase",
    });
    const syncedUser = await getUserByOpenId(externalId);
    if (syncedUser) return syncedUser;
    if (existing) return existing;
  } catch (err) {
    console.error("[Auth] Database user sync failed:", err instanceof Error ? err.message.slice(0, 120) : "unknown");
  }

  // Brief retry in case the database pool was warming up
  try {
    await new Promise(r => setTimeout(r, 600));
    const retryUser = await getUserByOpenId(externalId);
    if (retryUser) return retryUser;
  } catch (err) {
    console.error("[Auth] User lookup retry failed:", err instanceof Error ? err.message.slice(0, 120) : "unknown");
  }

  if (failureHolder) failureHolder.reason = "profile_sync_failed";
  return null;
}

export async function createContext(
  opts: CreateExpressContextOptions
): Promise<TrpcContext> {
  let user: User | null = null;
  const failureHolder: { reason?: string } = {};

  try { user = await authenticateSupabaseRequest(opts.req, failureHolder); } catch { user = null; }

  return {
    req: opts.req,
    res: opts.res,
    user,
    authFailureReason: failureHolder.reason,
    requestId: (opts.req as unknown as { requestId?: string }).requestId,
  };
}
