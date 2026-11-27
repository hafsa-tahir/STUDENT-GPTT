import type { Response } from "express";
import { logSecurityEvent } from "./errors";
import { acquireConcurrency, checkRateLimit, rateLimitHeaders, type PolicyName, type RateLimitResult } from "./rateLimit";

export const RATE_LIMIT_MESSAGE = "Too many requests. Please wait a moment and try again.";
export const TOKEN_BUDGET_MESSAGE = "You have reached today's AI usage budget. It resets within 24 hours.";

/** Policies that call an LLM: they also check the per-user daily AI token budget before doing any work. */
const AI_POLICIES = new Set<PolicyName>(["aiChat", "notes", "revision", "quiz", "flashcards", "research", "askDocument", "urlSummary"]);
export const BUSY_MESSAGE = "You already have requests in progress. Please wait for them to finish.";

export type Gate =
  | { allowed: true; release: () => Promise<void> }
  | { allowed: false; result: RateLimitResult; reason: "limit" | "backend_unavailable" | "concurrency" | "token_budget" };

/**
 * Checks the per-window rate limits and (optionally) the per-identity concurrency limit for a policy.
 * Always call `release()` (in a finally block) when `allowed` is true.
 */
export async function rateLimitGate(
  policy: PolicyName,
  identity: string,
  options: { concurrency?: boolean; feature?: string; tokenBudget?: boolean } = {}
): Promise<Gate> {
  // Cheap read-only check of the daily AI token budget first (consumes nothing; fails closed if the backend is down).
  if (options.tokenBudget ?? AI_POLICIES.has(policy)) {
    const budget = await checkRateLimit({ policy: "aiTokens", identity, cost: 0 });
    if (!budget.allowed) {
      logSecurityEvent("rate_limited", { policy: "aiTokens", reason: budget.reason ?? "limit" });
      return { allowed: false, result: budget, reason: budget.reason === "backend_unavailable" ? "backend_unavailable" : "token_budget" };
    }
  }
  const result = await checkRateLimit({ policy, identity });
  if (!result.allowed) {
    logSecurityEvent("rate_limited", {
      policy,
      window: result.windowName,
      reason: result.reason ?? "limit",
      identityHash: identity.slice(0, 2),
    });
    return { allowed: false, result, reason: result.reason === "backend_unavailable" ? "backend_unavailable" : "limit" };
  }
  if (options.concurrency) {
    const slot = await acquireConcurrency({ policy, identity });
    if (!slot.acquired) {
      logSecurityEvent("rate_limited", { policy, reason: "concurrency" });
      return {
        allowed: false,
        reason: "concurrency",
        result: { allowed: false, retryAfterSec: 5, limit: result.limit, remaining: 0, windowName: "concurrent", reason: "limit" },
      };
    }
    return { allowed: true, release: () => slot.release() };
  }
  return { allowed: true, release: async () => undefined };
}

/** Express helper: writes a 429/503 response when the gate denies. Returns the release function when allowed. */
export async function enforceHttpLimit(
  res: Response,
  policy: PolicyName,
  identity: string,
  options: { concurrency?: boolean } = {}
): Promise<{ ok: true; release: () => Promise<void> } | { ok: false }> {
  const gate = await rateLimitGate(policy, identity, options);
  if (gate.allowed) return { ok: true, release: gate.release };
  const headers = rateLimitHeaders(gate.result);
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  const status = gate.reason === "backend_unavailable" ? 503 : 429;
  res.status(status).json({
    error: gate.reason === "concurrency" ? BUSY_MESSAGE : gate.reason === "token_budget" ? TOKEN_BUDGET_MESSAGE : RATE_LIMIT_MESSAGE,
    retryAfterSeconds: gate.result.retryAfterSec,
  });
  return { ok: false };
}

