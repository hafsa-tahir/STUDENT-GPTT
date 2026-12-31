import type { SqlExecutor } from "./rateLimitStores";
import { RATE_LIMIT_DDL } from "./rateLimitStores";

/**
 * AI provider quota tracking, shared by every serverless instance through the database.
 *  - trackProviderUsage: requests + tokens per provider/model per UTC day (aiProviderQuota)
 *  - markProviderLimited / isProviderCoolingDown: a provider that answered 429 is skipped by all instances until its
 *    cooldown ends (read-through cache of the DB state, refreshed every 20 s; this cache is an optimisation, not a counter)
 * All functions are best-effort: tracking problems never break an AI response.
 */

const DAY_KEY = "CAST(DATE_FORMAT(UTC_TIMESTAMP(), '%Y%m%d') AS UNSIGNED)";
const YESTERDAY_KEY = "CAST(DATE_FORMAT(UTC_TIMESTAMP() - INTERVAL 1 DAY, '%Y%m%d') AS UNSIGNED)";
const CACHE_TTL_MS = 20_000;

let executorOverride: SqlExecutor | null = null;
let schemaReady: Promise<void> | null = null;
let cache: { at: number; cooldowns: Map<string, number> } = { at: 0, cooldowns: new Map() };

export function __setProviderQuotaExecutorForTests(exec: SqlExecutor | null): void {
  executorOverride = exec;
  schemaReady = null;
  cache = { at: 0, cooldowns: new Map() };
}

const isProduction = () => process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);

async function executor(): Promise<SqlExecutor | null> {
  if (executorOverride) return executorOverride;
  if (process.env.AI_PROVIDER_TRACKING === "false") return null;
  if (!process.env.DATABASE_URL || process.env.NODE_ENV === "test") return null;
  const { sharedSqlExecutor } = await import("../db");
  return sharedSqlExecutor;
}

async function ready(exec: SqlExecutor): Promise<void> {
  const autoCreate = process.env.RATE_LIMIT_AUTO_MIGRATE === "true" || (!isProduction() && process.env.RATE_LIMIT_AUTO_MIGRATE !== "false");
  if (!autoCreate) return;
  schemaReady ??= (async () => { for (const ddl of RATE_LIMIT_DDL) await exec.run(ddl, []); })().catch(error => { schemaReady = null; throw error; });
  await schemaReady;
}

/** "Groq (openai/gpt-oss-20b)" -> "groq:openai/gpt-oss-20b" ; Gemini keys collapse into one provider (quota is per project). */
export function providerKeyFor(candidate: { name: string; model: string }): string {
  const provider = candidate.name.split(/[\s(]/)[0].toLowerCase() || "unknown";
  // All Workers AI requests use the same account-level daily neuron allowance.
  if (provider === "cloudflare") return "cloudflare:account";
  return `${provider}:${candidate.model}`.slice(0, 96);
}

/** Parses a Retry-After header (seconds or HTTP date); falls back to 60 s. Clamped to 10 s .. 6 h. */
export function parseRetryAfterSeconds(header: string | null | undefined, now = Date.now()): number {
  let seconds = 60;
  if (header) {
    const n = Number(header);
    if (Number.isFinite(n)) seconds = n;
    else {
      const date = Date.parse(header);
      if (Number.isFinite(date)) seconds = Math.ceil((date - now) / 1000);
    }
  }
  return Math.min(6 * 3600, Math.max(10, Math.ceil(seconds)));
}

export async function trackProviderUsage(input: { providerKey: string; promptTokens: number; completionTokens: number }): Promise<void> {
  try {
    const exec = await executor();
    if (!exec) return;
    await ready(exec);
    const p = Math.max(0, Math.floor(input.promptTokens || 0));
    const c = Math.max(0, Math.floor(input.completionTokens || 0));
    await exec.run(
      `INSERT INTO \`aiProviderQuota\` (\`providerKey\`, \`dayKey\`, \`requests\`, \`promptTokens\`, \`completionTokens\`) VALUES (?, ${DAY_KEY}, 1, ${p}, ${c})
       ON DUPLICATE KEY UPDATE \`requests\` = \`requests\` + 1, \`promptTokens\` = \`promptTokens\` + ${p}, \`completionTokens\` = \`completionTokens\` + ${c}`,
      [input.providerKey.slice(0, 96)]
    );
  } catch (error) {
    console.warn("[ProviderQuota] usage tracking failed:", (error as Error)?.message?.slice(0, 120));
  }
}

export async function markProviderLimited(providerKey: string, retryAfterSec: number): Promise<void> {
  const cooldown = Math.min(6 * 3600, Math.max(10, Math.ceil(retryAfterSec)));
  cache.cooldowns.set(providerKey, Date.now() + cooldown * 1000); // immediate effect on this instance
  try {
    const exec = await executor();
    if (!exec) return;
    await ready(exec);
    await exec.run(
      `INSERT INTO \`aiProviderQuota\` (\`providerKey\`, \`dayKey\`, \`rateLimited\`, \`cooldownUntil\`) VALUES (?, ${DAY_KEY}, 1, UNIX_TIMESTAMP() + ${cooldown})
       ON DUPLICATE KEY UPDATE \`rateLimited\` = \`rateLimited\` + 1, \`cooldownUntil\` = GREATEST(\`cooldownUntil\`, UNIX_TIMESTAMP() + ${cooldown})`,
      [providerKey.slice(0, 96)]
    );
  } catch (error) {
    console.warn("[ProviderQuota] cooldown write failed:", (error as Error)?.message?.slice(0, 120));
  }
}

async function refreshCooldowns(exec: SqlExecutor): Promise<void> {
  const { rows } = await exec.run(
    `SELECT \`providerKey\`, MAX(\`cooldownUntil\`) AS cu FROM \`aiProviderQuota\` WHERE \`dayKey\` >= ${YESTERDAY_KEY} AND \`cooldownUntil\` > UNIX_TIMESTAMP() GROUP BY \`providerKey\``,
    []
  );
  const map = new Map<string, number>();
  for (const row of rows) map.set(String(row.providerKey), Number(row.cu) * 1000);
  // keep local marks that are newer than what the DB reported
  for (const [key, until] of cache.cooldowns) if (until > (map.get(key) ?? 0) && until > Date.now()) map.set(key, until);
  cache = { at: Date.now(), cooldowns: map };
}

export async function isProviderCoolingDown(providerKey: string): Promise<boolean> {
  try {
    if (Date.now() - cache.at > CACHE_TTL_MS) {
      const exec = await executor();
      if (exec) {
        await ready(exec);
        await refreshCooldowns(exec);
      } else {
        cache.at = Date.now();
      }
    }
  } catch {
    cache.at = Date.now() - CACHE_TTL_MS + 5000; // retry soon, but do not hammer a failing database
  }
  return (cache.cooldowns.get(providerKey) ?? 0) > Date.now();
}

export interface ProviderQuotaRow {
  providerKey: string;
  dayKey: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  rateLimited: number;
  cooldownUntil: number;
}

export async function getProviderQuotaSummary(days = 1): Promise<ProviderQuotaRow[]> {
  const exec = await executor();
  if (!exec) return [];
  await ready(exec);
  const span = Math.max(1, Math.min(31, Math.floor(days)));
  const { rows } = await exec.run(
    `SELECT \`providerKey\`, \`dayKey\`, \`requests\`, \`promptTokens\`, \`completionTokens\`, \`rateLimited\`, \`cooldownUntil\` FROM \`aiProviderQuota\`
     WHERE \`dayKey\` >= CAST(DATE_FORMAT(UTC_TIMESTAMP() - INTERVAL ${span - 1} DAY, '%Y%m%d') AS UNSIGNED) ORDER BY \`dayKey\` DESC, \`requests\` DESC LIMIT 200`,
    []
  );
  return rows.map(r => ({
    providerKey: String(r.providerKey), dayKey: Number(r.dayKey), requests: Number(r.requests),
    promptTokens: Number(r.promptTokens), completionTokens: Number(r.completionTokens),
    rateLimited: Number(r.rateLimited), cooldownUntil: Number(r.cooldownUntil),
  }));
}


// ---------------------------------------------------------------------------------------------------------------------
// Pre-call quota ENFORCEMENT. A provider that has a configured daily cap is reserved atomically BEFORE the external
// request is sent; when the cap is reached the candidate is skipped (no network call is made). After the call only the
// token estimate is corrected (settleProviderUsage). Providers without a cap are only tracked (trackProviderUsage).
// ---------------------------------------------------------------------------------------------------------------------

export interface ProviderCap { rpd?: number; tpd?: number }

/** Free-tier daily limits with ~5 % safety margin. Override / extend with AI_PROVIDER_LIMITS (JSON, see .env.example). */
const DEFAULT_CAPS: Record<string, ProviderCap> = {
  // Gemma 4 26B: 9,091 neurons/M input and 27,273/M output tokens.
  // 330k total tokens at the higher rate is about 9,000 neurons; conservative app-side guard.
  // Cloudflare enforces the actual 10,000-neuron/day Free plan limit even if estimates or tracking fail.
  "cloudflare:account": { tpd: 330_000 },
  "groq:openai/gpt-oss-20b": { rpd: 950, tpd: 190_000 },
  "groq:openai/gpt-oss-120b": { rpd: 950, tpd: 190_000 },
};

export function getProviderCaps(env: NodeJS.ProcessEnv = process.env): Record<string, ProviderCap> {
  const caps: Record<string, ProviderCap> = { ...DEFAULT_CAPS };
  const raw = env.AI_PROVIDER_LIMITS?.trim();
  if (!raw) return caps;
  try {
    const parsed = JSON.parse(raw) as Record<string, ProviderCap | null>;
    for (const [key, value] of Object.entries(parsed)) {
      if (value === null) { delete caps[key]; continue; } // null disables a default cap
      const rpd = Number(value?.rpd), tpd = Number(value?.tpd);
      const cap: ProviderCap = {};
      if (Number.isFinite(rpd) && rpd > 0) cap.rpd = Math.floor(rpd);
      if (Number.isFinite(tpd) && tpd > 0) cap.tpd = Math.floor(tpd);
      if (cap.rpd || cap.tpd) caps[key.slice(0, 96)] = cap;
    }
  } catch {
    console.warn("[ProviderQuota] AI_PROVIDER_LIMITS is not valid JSON; using defaults only.");
  }
  return caps;
}

/** Exact key wins, then a "<provider>:*" wildcard. */
export function capForProvider(providerKey: string, caps = getProviderCaps()): ProviderCap | null {
  return caps[providerKey] ?? caps[`${providerKey.split(":")[0]}:*`] ?? null;
}

export interface Reservation { allowed: boolean; reserved: boolean; reservedTokens: number; reason?: "request_cap" | "token_cap" | "unavailable" }

/**
 * Atomically reserve one request (+ an estimated token count) against the provider's daily cap.
 * Concurrency-safe: a single conditional UPDATE decides; two parallel callers can never both take the last slot.
 * Backend errors: fail OPEN for the provider cap only (the per-user quotas stay fail-closed, and the provider itself
 * will answer 429, which puts it on cooldown) so a database blip does not take every AI feature down.
 */
export async function reserveProviderRequest(providerKey: string, estimatedTokens: number): Promise<Reservation> {
  const cap = capForProvider(providerKey);
  if (!cap) return { allowed: true, reserved: false, reservedTokens: 0 };
  const est = Math.max(0, Math.min(1_000_000, Math.floor(estimatedTokens || 0)));
  try {
    const exec = await executor();
    if (!exec) return { allowed: true, reserved: false, reservedTokens: 0 };
    await ready(exec);
    const key = providerKey.slice(0, 96);
    const rpd = cap.rpd ?? 2_000_000_000;
    const tpd = cap.tpd ?? 9_000_000_000_000;
    const reserve = () => exec.run(
      `UPDATE \`aiProviderQuota\` SET \`requests\` = \`requests\` + 1, \`promptTokens\` = \`promptTokens\` + ${est}
       WHERE \`providerKey\` = ? AND \`dayKey\` = ${DAY_KEY} AND \`requests\` < ${rpd} AND (\`promptTokens\` + \`completionTokens\` + ${est}) <= ${tpd}`,
      [key]
    );
    // Steady state = ONE conditional UPDATE. 0 rows means "row for today missing" OR "cap reached": create the row
    // (INSERT IGNORE is idempotent and race-safe) and try once more; a second 0 is a genuine cap denial.
    let result = await reserve();
    if (result.affectedRows < 1) {
      await exec.run(`INSERT IGNORE INTO \`aiProviderQuota\` (\`providerKey\`, \`dayKey\`) VALUES (?, ${DAY_KEY})`, [key]);
      result = await reserve();
    }
    if (result.affectedRows >= 1) return { allowed: true, reserved: true, reservedTokens: est };
    // Not reserved: work out which limit was hit (diagnostics only, never used for the decision)
    const { rows } = await exec.run(`SELECT \`requests\` FROM \`aiProviderQuota\` WHERE \`providerKey\` = ? AND \`dayKey\` = ${DAY_KEY}`, [key]);
    const requests = Number(rows[0]?.requests ?? 0);
    return { allowed: false, reserved: false, reservedTokens: 0, reason: requests >= rpd ? "request_cap" : "token_cap" };
  } catch (error) {
    console.warn("[ProviderQuota] reservation failed (allowing the call):", (error as Error)?.message?.slice(0, 120));
    return { allowed: true, reserved: false, reservedTokens: 0, reason: "unavailable" };
  }
}

/** Corrects a reservation with the real token usage (requests were already counted by the reservation). */
export async function settleProviderUsage(input: { providerKey: string; reservedTokens: number; promptTokens: number; completionTokens: number }): Promise<void> {
  try {
    const exec = await executor();
    if (!exec) return;
    await ready(exec);
    const reserved = Math.max(0, Math.floor(input.reservedTokens || 0));
    const p = Math.max(0, Math.floor(input.promptTokens || 0));
    const c = Math.max(0, Math.floor(input.completionTokens || 0));
    await exec.run(
      `UPDATE \`aiProviderQuota\` SET \`promptTokens\` = GREATEST(0, \`promptTokens\` + ${p - reserved}), \`completionTokens\` = \`completionTokens\` + ${c}
       WHERE \`providerKey\` = ? AND \`dayKey\` = ${DAY_KEY}`,
      [input.providerKey.slice(0, 96)]
    );
  } catch (error) {
    console.warn("[ProviderQuota] settle failed:", (error as Error)?.message?.slice(0, 120));
  }
}

/** Rough token estimate for a chat payload (chars / 4) plus the requested completion budget. */
export function estimateRequestTokens(messages: unknown, maxTokens: number): number {
  let chars = 0;
  try { chars = JSON.stringify(messages ?? "").length; } catch { chars = 0; }
  return Math.ceil(chars / 4) + Math.max(0, Math.floor(maxTokens || 0));
}
