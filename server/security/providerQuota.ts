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

