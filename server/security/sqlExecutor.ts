import type mysql from "mysql2";
import type { SqlExecutor } from "./rateLimitStores";

/** Transient errors where the statement was rolled back and a retry is safe: deadlock, lock wait timeout, TiDB write conflict. */
const RETRYABLE_ERRNO = new Set([1213, 1205, 9007, 8022, 8028]);
const MAX_ATTEMPTS = 4;

function isRetryable(error: unknown): boolean {
  const e = error as { errno?: number; code?: string };
  return (typeof e?.errno === "number" && RETRYABLE_ERRNO.has(e.errno)) || e?.code === "ER_LOCK_DEADLOCK" || e?.code === "ER_LOCK_WAIT_TIMEOUT";
}

/**
 * Wraps a mysql2 pool as a minimal SQL executor with a per-statement timeout.
 * Every rate-limit statement is a single autocommit statement, so a deadlock/write-conflict victim is rolled back
 * completely and can be retried safely (with jitter).
 */
export function poolExecutor(getPool: () => Promise<mysql.Pool | null>, timeoutMs = 2500): SqlExecutor {
  return {
    async run(sql: string, params: unknown[] = []) {
      let lastError: unknown;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
          const pool = await getPool();
          if (!pool) throw new Error("database unavailable");
          const [result] = await pool.promise().query({ sql, values: params as any[], timeout: timeoutMs });
          if (Array.isArray(result)) return { affectedRows: 0, rows: result as Record<string, any>[] };
          return { affectedRows: Number((result as { affectedRows?: number }).affectedRows ?? 0), rows: [] };
        } catch (error) {
          lastError = error;
          if (!isRetryable(error) || attempt === MAX_ATTEMPTS - 1) throw error;
          await new Promise(resolve => setTimeout(resolve, 5 + Math.random() * 25 * (attempt + 1)));
        }
      }
      throw lastError;
    },
  };
}
