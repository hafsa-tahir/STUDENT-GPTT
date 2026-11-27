import { DatabaseStore, type SqlExecutor } from "./rateLimitStores";

export interface CleanupResult {
  rateLimitCounters: number;
  rateLimitSlots: number;
  aiProviderQuota: number;
  aiRequests: number;
  usageCounters: number;
}

const envDays = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
};

/**
 * Deletes expired data in bounded batches (safe to run concurrently, idempotent):
 *  - rate-limit counters past their expiry and idle concurrency slots
 *  - provider quota rows older than PROVIDER_QUOTA_RETENTION_DAYS (60)
 *  - aiRequests older than AI_REQUESTS_RETENTION_DAYS (90)
 *  - monthly usageCounters older than 13 months
 * Triggered daily by Vercel Cron (GET /api/maintenance/cleanup with CRON_SECRET) and opportunistically by the limiter.
 */
export async function runCleanup(exec: SqlExecutor, options: { batch?: number; maxBatches?: number } = {}): Promise<CleanupResult> {
  const batch = Math.max(100, Math.min(10_000, options.batch ?? 2000));
  const maxBatches = Math.max(1, Math.min(20, options.maxBatches ?? 5));
  const result: CleanupResult = { rateLimitCounters: 0, rateLimitSlots: 0, aiProviderQuota: 0, aiRequests: 0, usageCounters: 0 };
  const store = new DatabaseStore(exec);

  for (let i = 0; i < maxBatches; i++) {
    const r = await store.cleanup(batch);
    result.rateLimitCounters += r.counters;
    result.rateLimitSlots += r.slots;
    if (r.counters < batch && r.slots < batch) break;
  }

  const providerDays = envDays("PROVIDER_QUOTA_RETENTION_DAYS", 60);
  const requestDays = envDays("AI_REQUESTS_RETENTION_DAYS", 90);
  const cutoffMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 13, 1)).toISOString().slice(0, 7);

  const loop = async (sql: string, params: unknown[], key: keyof CleanupResult) => {
    for (let i = 0; i < maxBatches; i++) {
      const r = await exec.run(sql, params);
      result[key] += r.affectedRows;
      if (r.affectedRows < batch) break;
    }
  };
  await loop(
    `DELETE FROM \`aiProviderQuota\` WHERE \`dayKey\` < CAST(DATE_FORMAT(UTC_TIMESTAMP() - INTERVAL ${providerDays} DAY, '%Y%m%d') AS UNSIGNED) LIMIT ${batch}`,
    [], "aiProviderQuota"
  );
  await loop(`DELETE FROM \`aiRequests\` WHERE \`createdAt\` < (UTC_TIMESTAMP() - INTERVAL ${requestDays} DAY) LIMIT ${batch}`, [], "aiRequests");
  await loop(`DELETE FROM \`usageCounters\` WHERE \`periodKey\` < ? LIMIT ${batch}`, [cutoffMonth], "usageCounters");
  return result;
}

