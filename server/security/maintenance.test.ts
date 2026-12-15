import { afterEach, describe, expect, it } from "vitest";
import { runCleanup } from "./maintenance";
import type { SqlExecutor } from "./rateLimitStores";

describe("runCleanup time budget", () => {
  afterEach(() => { delete process.env.PROVIDER_QUOTA_RETENTION_DAYS; });

  it("stops before the serverless time limit and reports partial=true (the next daily run continues)", async () => {
    let calls = 0;
    // every statement is slow and always reports a FULL batch, i.e. there would be more to delete
    const slow: SqlExecutor = { run: async () => { calls++; await new Promise(r => setTimeout(r, 300)); return { affectedRows: 2000, rows: [] }; } };
    const started = Date.now();
    const result = await runCleanup(slow, { batch: 2000, maxBatches: 20, timeBudgetMs: 500 });
    expect(result.partial).toBe(true);
    expect(Date.now() - started).toBeLessThan(2500); // bounded by the budget, not by 20 batches x 5 loops
    expect(calls).toBeLessThan(6);
  });

  it("reports partial=false when everything finished within the budget", async () => {
    const quick: SqlExecutor = { run: async () => ({ affectedRows: 0, rows: [] }) };
    const result = await runCleanup(quick, { timeBudgetMs: 5000 });
    expect(result).toMatchObject({ partial: false, rateLimitCounters: 0, aiRequests: 0 });
  });
});

