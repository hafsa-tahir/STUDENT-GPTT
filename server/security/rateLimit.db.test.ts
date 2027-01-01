import fs from "node:fs";
import path from "node:path";
import mysql from "mysql2";
import { resetAndMigrate, resolveTestDatabase, testConnectionOptions } from "./testDatabase";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseStore, RATE_LIMIT_DDL, type SqlExecutor, type WindowSpec } from "./rateLimitStores";
import { poolExecutor } from "./sqlExecutor";
import {
  __resetRateLimitForTests, __setRateLimitExecutorForTests, acquireConcurrency, chargeUsage, checkRateLimit, resolveBackend,
} from "./rateLimit";
import {
  __setProviderQuotaExecutorForTests, getProviderQuotaSummary, isProviderCoolingDown, markProviderLimited, trackProviderUsage, reserveProviderRequest, settleProviderUsage, reserveCloudflareRequest, settleCloudflareUsage, cloudflareMicroNeurons, CLOUDFLARE_GRANITE_MODEL, CLOUDFLARE_GEMMA_MODEL, CLOUDFLARE_NEURON_LEDGER,
} from "./providerQuota";
import { runCleanup } from "./maintenance";

/**
 * Real-database tests for the database-backed rate limiter (MySQL/MariaDB/TiDB-compatible SQL).
 * Needs a dedicated throw-away TEST database (see security/TIDB_TEST_DATABASE.md). DROPS ALL TABLES in it, therefore
 * resolveTestDatabase() demands: name ends with "_test", TEST_DATABASE_CONFIRM_DROP=<name>, differs from DATABASE_URL.
 * Skipped (not failed) when TEST_DATABASE_URL is unset; throws (fails loudly) when it is set but unsafe.
 */
const testDb = resolveTestDatabase();
const url = testDb.url;
const enabled = testDb.enabled;

const m: WindowSpec = { name: "minute", limit: 5, windowSec: 60 };
const id = (s: string) => `hash-${s}`;

describe.skipIf(!enabled)("database-backed rate limiting (real SQL)", () => {
  const pools: mysql.Pool[] = [];
  const makePool = () => {
    const pool = mysql.createPool({ ...testConnectionOptions(url!), connectionLimit: 20, waitForConnections: true, queueLimit: 0 });
    pools.push(pool);
    return pool;
  };
  let admin: mysql.Pool;
  let exec: SqlExecutor;
  /** Simulates N independent serverless instances: separate pools and separate store objects, shared database. */
  let instances: DatabaseStore[];
  const q = async (sql: string, params: unknown[] = []) => (await admin.promise().query(sql, params))[0] as any;

  beforeAll(async () => {
    admin = makePool();
    exec = poolExecutor(async () => admin);
    // Apply the REAL drizzle migrations (also proves migration 0006 is valid SQL on a real server).
    // start from an empty schema every run (gated: this is a throw-away TEST database)
    const conn = await admin.promise().getConnection(); // FOREIGN_KEY_CHECKS is per connection: use one for the whole reset
    try {
      const cq = async (sql: string) => (await conn.query(sql))[0];
      await resetAndMigrate(cq, async () => ((await cq("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()")) as any[]).map(r => String(r.name ?? r.NAME ?? r.TABLE_NAME)));
    } finally { conn.release(); }
    // one pool per simulated serverless instance (created ONCE; each has its own connections and store object)
    instances = Array.from({ length: 4 }, () => {
      const pool = makePool();
      return new DatabaseStore(poolExecutor(async () => pool));
    });
  }, 120_000);

  beforeEach(async () => {
    await q("DELETE FROM rateLimitCounters");
    await q("DELETE FROM rateLimitSlots");
    await q("DELETE FROM aiProviderQuota");
    __resetRateLimitForTests();
    __setProviderQuotaExecutorForTests(null);
  });

  afterAll(async () => {
    __resetRateLimitForTests();
    for (const p of pools) await p.promise().end().catch(() => undefined);
  });

  const store = () => instances[0];
  const consume = (win: WindowSpec[], who = "u", cost = 1, policy = "test", s = store()) =>
    s.consume({ policy, identityHash: id(who), windows: win, cost });

  it("migration 0006 created the three tables and matches the DDL constant", async () => {
    const cols = async (t: string) => (await q(`SHOW COLUMNS FROM \`${t}\``)).map((r: any) => r.Field).sort();
    expect(await cols("rateLimitCounters")).toEqual(["bucketKey", "expiresAt", "policy", "w0Count", "w0Start", "w1Count", "w1Start", "w2Count", "w2Start"]);
    expect(await cols("rateLimitSlots")).toEqual(["bucketKey", "expiresAtMs", "slot", "token"]);
    expect(await cols("aiProviderQuota")).toEqual(["cooldownUntil", "completionTokens", "dayKey", "promptTokens", "providerKey", "rateLimited", "requests", "updatedAt"].sort());
    const migration = fs.readFileSync(path.join(process.cwd(), "drizzle/0006_dazzling_tenebrous.sql"), "utf8");
    for (const ddl of RATE_LIMIT_DDL) {
      const table = /EXISTS `(\w+)`/.exec(ddl)![1];
      const ddlCols = [...ddl.matchAll(/^\s+`(\w+)`\s+(?:varchar|int|bigint|timestamp)/gm)].map(x => x[1]).sort();
      const block = new RegExp(`CREATE TABLE \`${table}\` \\(([\\s\\S]*?)\\);`).exec(migration)![1];
      const migCols = [...block.matchAll(/^\s+`(\w+)`\s+(?:varchar|int|bigint|timestamp)/gm)].map(x => x[1]).sort();
      expect(ddlCols, table).toEqual(migCols);
    }
  });

  it("allows exactly `limit` sequential requests, then denies with a sane Retry-After", async () => {
    for (let i = 0; i < 5; i++) expect((await consume([m])).allowed).toBe(true);
    const denied = await consume([m]);
    expect(denied).toMatchObject({ allowed: false, limit: 5, windowName: "minute" });
    expect(denied.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(denied.retryAfterSec).toBeLessThanOrEqual(60);
  });

  it("denied requests do NOT consume quota; the window resets lazily using the database clock", async () => {
    for (let i = 0; i < 12; i++) await consume([m]);
    const [row] = await q("SELECT w0Count, w0Start FROM rateLimitCounters");
    expect(row.w0Count).toBe(5);
    await q("UPDATE rateLimitCounters SET w0Start = w0Start - 1"); // pretend the minute ended
    expect((await consume([m])).allowed).toBe(true);
    expect((await q("SELECT w0Count FROM rateLimitCounters"))[0].w0Count).toBe(1);
  });

  it("check-only (cost 0) never writes and reflects the current state", async () => {
    expect((await consume([m], "fresh", 0)).allowed).toBe(true);
    expect((await q("SELECT COUNT(*) AS n FROM rateLimitCounters"))[0].n).toBe(0);
    for (let i = 0; i < 5; i++) await consume([m], "fresh");
    expect((await consume([m], "fresh", 0)).allowed).toBe(false);
    expect((await q("SELECT w0Count FROM rateLimitCounters"))[0].w0Count).toBe(5);
  });

  it("multiple windows are all-or-nothing: a denial by one window never consumes the other", async () => {
    const win: WindowSpec[] = [{ name: "minute", limit: 3, windowSec: 60 }, { name: "day", limit: 5, windowSec: 86400 }];
    for (let i = 0; i < 3; i++) expect((await consume(win)).allowed).toBe(true);
    const byMinute = await consume(win);
    expect(byMinute).toMatchObject({ allowed: false, windowName: "minute" });
    expect((await q("SELECT w0Count, w1Count FROM rateLimitCounters"))[0]).toMatchObject({ w0Count: 3, w1Count: 3 });
    await q("UPDATE rateLimitCounters SET w0Start = w0Start - 1"); // next minute
    expect((await consume(win)).allowed).toBe(true);
    expect((await consume(win)).allowed).toBe(true);
    const byDay = await consume(win);
    expect(byDay).toMatchObject({ allowed: false, windowName: "day" });
    expect(byDay.retryAfterSec).toBeGreaterThan(60);
    expect((await q("SELECT w0Count, w1Count FROM rateLimitCounters"))[0]).toMatchObject({ w0Count: 2, w1Count: 5 });
  });

  it("is ATOMIC across independent instances: 400 concurrent requests, limit 50 -> exactly 50 allowed", async () => {
    const win: WindowSpec[] = [{ name: "minute", limit: 50, windowSec: 60 }];
    const results = await Promise.all(Array.from({ length: 400 }, (_, i) => consume(win, "shared-user", 1, "burst", instances[i % instances.length])));
    expect(results.filter(r => r.allowed).length).toBe(50);
    expect((await q("SELECT w0Count FROM rateLimitCounters"))[0].w0Count).toBe(50);
  }, 60_000);

  it("is atomic with two windows under concurrency (minute 20 / day 30)", async () => {
    const win: WindowSpec[] = [{ name: "minute", limit: 20, windowSec: 60 }, { name: "day", limit: 30, windowSec: 86400 }];
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => consume(win, "two-win", 1, "two", instances[i % 4])));
    expect(results.filter(r => r.allowed).length).toBe(20);
    expect((await q("SELECT w0Count, w1Count FROM rateLimitCounters"))[0]).toMatchObject({ w0Count: 20, w1Count: 20 });
  }, 60_000);

  it("isolates identities and policies", async () => {
    for (let i = 0; i < 5; i++) await consume([m], "alice", 1, "p1");
    expect((await consume([m], "alice", 1, "p1")).allowed).toBe(false);
    expect((await consume([m], "bob", 1, "p1")).allowed).toBe(true);
    expect((await consume([m], "alice", 1, "p2")).allowed).toBe(true);
  });

  it("stores only hashed bucket keys (no raw identities)", async () => {
    await store().consume({ policy: "auth", identityHash: "sha-of-victim@example.com|1.2.3.4", windows: [m], cost: 1 });
    const rows = await q("SELECT bucketKey, policy FROM rateLimitCounters");
    expect(rows).toHaveLength(1);
    expect(rows[0].bucketKey).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toMatch(/victim|1\.2\.3\.4/);
  });

  it("cost-based budgets (token accounting): admit while under the limit, atomic add() under concurrency", async () => {
    const day: WindowSpec[] = [{ name: "day", limit: 100, windowSec: 86400 }];
    for (let i = 0; i < 3; i++) expect((await consume(day, "tok", 40)).allowed).toBe(true); // 0 -> 40 -> 80 -> 120 (one overshoot, by design)
    expect((await consume(day, "tok", 40)).allowed).toBe(false);
    await Promise.all(Array.from({ length: 200 }, (_, i) => instances[i % 4].add({ policy: "sum", identityHash: id("sum"), windows: day, amount: 1 })));
    expect((await q("SELECT w0Count FROM rateLimitCounters WHERE policy = 'sum'"))[0].w0Count).toBe(200);
  }, 60_000);

  it("concurrency slots: exactly `max` winners across instances; release frees one; double/foreign release is harmless", async () => {
    const args = { policy: "slots", identityHash: id("c"), max: 2, ttlSec: 120 };
    const leases = await Promise.all(Array.from({ length: 60 }, (_, i) => instances[i % 4].acquireSlot(args)));
    const won = leases.filter(l => l.acquired);
    expect(won).toHaveLength(2);
    await won[0].release();
    await won[0].release(); // idempotent
    const again = await Promise.all(Array.from({ length: 20 }, (_, i) => instances[i % 4].acquireSlot(args)));
    expect(again.filter(l => l.acquired)).toHaveLength(1);
    await won[1].release();
    expect((await store().acquireSlot(args)).acquired).toBe(true);
  }, 60_000);

  it("a crashed holder's lease expires; a stale release can never free a newer holder's slot", async () => {
    const args = { policy: "slots", identityHash: id("stale"), max: 1, ttlSec: 120 };
    const a = await store().acquireSlot(args);
    expect(a.acquired).toBe(true);
    expect((await store().acquireSlot(args)).acquired).toBe(false);
    await q("UPDATE rateLimitSlots SET expiresAtMs = 1"); // A crashed long ago
    const b = await store().acquireSlot(args);
    expect(b.acquired).toBe(true);
    await a.release(); // stale token: must not free B's slot
    expect((await store().acquireSlot(args)).acquired).toBe(false);
    await b.release();
    expect((await store().acquireSlot(args)).acquired).toBe(true);
  });

  it("cleanup removes only expired counters and long-idle slots", async () => {
    await consume([m], "live");
    await consume([m], "old");
    await q("UPDATE rateLimitCounters SET expiresAt = 1 WHERE bucketKey <> (SELECT bucketKey FROM (SELECT bucketKey FROM rateLimitCounters ORDER BY bucketKey LIMIT 1) t)");
    const before = (await q("SELECT COUNT(*) AS n FROM rateLimitCounters"))[0].n;
    const held = await store().acquireSlot({ policy: "s", identityHash: id("held"), max: 1, ttlSec: 120 });
    const idle = await store().acquireSlot({ policy: "s", identityHash: id("idle"), max: 1, ttlSec: 120 });
    await idle.release();
    await q("UPDATE rateLimitSlots SET expiresAtMs = 5 WHERE token IS NULL");
    const result = await store().cleanup(100);
    expect(result.counters).toBe(before - 1);
    expect(result.slots).toBe(1);
    expect((await q("SELECT COUNT(*) AS n FROM rateLimitCounters"))[0].n).toBe(1);
    expect((await q("SELECT COUNT(*) AS n FROM rateLimitSlots"))[0].n).toBe(1); // the held lease survives
    await held.release();
  });

  describe("facade (checkRateLimit / acquireConcurrency / chargeUsage) on the database backend", () => {
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const k of ["RATE_LIMIT_BACKEND", "RATE_LIMIT_AICHAT_MINUTE", "RATE_LIMIT_AITOKENS_DAY"]) { saved[k] = process.env[k]; }
      process.env.RATE_LIMIT_BACKEND = "database";
      __setRateLimitExecutorForTests(exec);
    });
    afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

    it("enforces per-minute and per-day limits for a user", async () => {
      process.env.RATE_LIMIT_AICHAT_MINUTE = "4";
      const results = [];
      for (let i = 0; i < 6; i++) results.push(await checkRateLimit({ policy: "aiChat", identity: "u:1" }));
      expect(results.filter(r => r.allowed)).toHaveLength(4);
      expect(results[5]).toMatchObject({ allowed: false, reason: "limit", windowName: "minute" });
      expect((await checkRateLimit({ policy: "aiChat", identity: "u:2" })).allowed).toBe(true);
    });

    it("daily AI token budget: charge after the call, then the pre-check denies", async () => {
      process.env.RATE_LIMIT_AITOKENS_DAY = "1000";
      expect((await checkRateLimit({ policy: "aiTokens", identity: "u:9", cost: 0 })).allowed).toBe(true);
      await chargeUsage({ policy: "aiTokens", identity: "u:9", amount: 600 });
      expect((await checkRateLimit({ policy: "aiTokens", identity: "u:9", cost: 0 })).allowed).toBe(true);
      await chargeUsage({ policy: "aiTokens", identity: "u:9", amount: 600 });
      expect(await checkRateLimit({ policy: "aiTokens", identity: "u:9", cost: 0 })).toMatchObject({ allowed: false, reason: "limit" });
    });

    it("concurrency via the facade", async () => {
      const a = await acquireConcurrency({ policy: "aiChat", identity: "u:5" });
      const b = await acquireConcurrency({ policy: "aiChat", identity: "u:5" });
      const c = await acquireConcurrency({ policy: "aiChat", identity: "u:5" });
      expect([a.acquired, b.acquired, c.acquired]).toEqual([true, true, false]);
      await a.release();
      expect((await acquireConcurrency({ policy: "aiChat", identity: "u:5" })).acquired).toBe(true);
    });

    it("FAIL CLOSED for expensive policies / strict degraded cap (not unlimited) for cheap ones when the database errors", async () => {
      const broken: SqlExecutor = { run: async () => { const e: any = new Error("Table 'x.rateLimitCounters' doesn't exist"); e.code = "ER_NO_SUCH_TABLE"; throw e; } };
      __setRateLimitExecutorForTests(broken);
      expect(await checkRateLimit({ policy: "aiChat", identity: "u:1" })).toMatchObject({ allowed: false, reason: "backend_unavailable", retryAfterSec: 30 });
      expect(await checkRateLimit({ policy: "notes", identity: "u:1" })).toMatchObject({ allowed: false, reason: "backend_unavailable" });
      expect((await acquireConcurrency({ policy: "aiChat", identity: "u:1" })).acquired).toBe(false);
      expect((await checkRateLimit({ policy: "api", identity: "u:1" })).allowed).toBe(true); // cheap: degraded mode still serves...
      expect((await checkRateLimit({ policy: "ipUnauthenticated", identity: "ip:1.2.3.4" })).allowed).toBe(true);
      let served = 0; // ...but only up to a quarter of the normal limits, so an outage is not an unlimited abuse window
      vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00.250Z"));
      for (let i = 0; i < 400; i++) if ((await checkRateLimit({ policy: "api", identity: "u:flood" })).allowed) served++;
      vi.useRealTimers();
      expect(served).toBe(3); // 15/s per user -> 25 % = 3 within one second (and at most 30 per minute)
    });

    it("never falls back to in-process counters: with a broken database the memory store is not used", async () => {
      __setRateLimitExecutorForTests({ run: async () => { throw new Error("connection lost"); } });
      let allowed = 0;
      for (let i = 0; i < 30; i++) if ((await checkRateLimit({ policy: "tts", identity: "u:77" })).allowed) allowed++;
      expect(allowed).toBe(0); // fail closed every time; there is no per-instance counter that "enforces" instead
    });
  });

  describe("AI provider quota tracking", () => {
    it("counts requests/tokens atomically across concurrent writers", async () => {
      __setProviderQuotaExecutorForTests(exec);
      await Promise.all(Array.from({ length: 100 }, () => trackProviderUsage({ providerKey: "groq:openai/gpt-oss-20b", promptTokens: 10, completionTokens: 5 })));
      const rows = await getProviderQuotaSummary(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ providerKey: "groq:openai/gpt-oss-20b", requests: 100, promptTokens: 1000, completionTokens: 500 });
    });

    it("a 429 puts a provider on a cooldown that other instances (fresh caches) honour, and it expires", async () => {
      __setProviderQuotaExecutorForTests(exec);
      await markProviderLimited("groq:qwen/qwen3.8-27b", 3600);
      __setProviderQuotaExecutorForTests(exec); // a different "instance": empty local cache, same database
      expect(await isProviderCoolingDown("groq:qwen/qwen3.8-27b")).toBe(true);
      expect(await isProviderCoolingDown("groq:openai/gpt-oss-120b")).toBe(false);
      await q("UPDATE aiProviderQuota SET cooldownUntil = 1");
      __setProviderQuotaExecutorForTests(exec);
      expect(await isProviderCoolingDown("groq:qwen/qwen3.8-27b")).toBe(false);
      const [row] = await getProviderQuotaSummary(1);
      expect(row.rateLimited).toBe(1);
    });
  });

  describe("AI provider quota ENFORCEMENT (reserved before the external call)", () => {
    const saved = process.env.AI_PROVIDER_LIMITS;
    afterAll(() => { if (saved === undefined) delete process.env.AI_PROVIDER_LIMITS; else process.env.AI_PROVIDER_LIMITS = saved; });

    it("request cap is atomic: 100 concurrent reservations, cap 10 -> exactly 10 allowed, row never exceeds the cap", async () => {
      process.env.AI_PROVIDER_LIMITS = JSON.stringify({ "test:p": { rpd: 10 } });
      __setProviderQuotaExecutorForTests(exec);
      const results = await Promise.all(Array.from({ length: 100 }, () => reserveProviderRequest("test:p", 10)));
      expect(results.filter(r => r.allowed)).toHaveLength(10);
      expect(results.filter(r => !r.allowed).every(r => r.reason === "request_cap")).toBe(true);
      expect((await getProviderQuotaSummary(1))[0]).toMatchObject({ providerKey: "test:p", requests: 10 });
    });

    it("token cap is atomic: tpd 1000, 300 per reservation, 10 concurrent -> exactly 3 allowed", async () => {
      process.env.AI_PROVIDER_LIMITS = JSON.stringify({ "test:t": { tpd: 1000 } });
      __setProviderQuotaExecutorForTests(exec);
      const results = await Promise.all(Array.from({ length: 10 }, () => reserveProviderRequest("test:t", 300)));
      expect(results.filter(r => r.allowed)).toHaveLength(3);
      expect(results.filter(r => !r.allowed).every(r => r.reason === "token_cap")).toBe(true);
    });

    it("settling replaces the estimate with real usage (and never double-counts the request)", async () => {
      process.env.AI_PROVIDER_LIMITS = JSON.stringify({ "test:s": { rpd: 100, tpd: 100000 } });
      __setProviderQuotaExecutorForTests(exec);
      const r = await reserveProviderRequest("test:s", 500);
      expect(r).toMatchObject({ allowed: true, reserved: true, reservedTokens: 500 });
      await settleProviderUsage({ providerKey: "test:s", reservedTokens: r.reservedTokens, promptTokens: 120, completionTokens: 30 });
      expect((await getProviderQuotaSummary(1))[0]).toMatchObject({ requests: 1, promptTokens: 120, completionTokens: 30 });
    });

    it("Cloudflare reserves a single shared neuron budget across mixed models and settles actual use", async () => {
      __setProviderQuotaExecutorForTests(exec);
      const old = process.env.CLOUDFLARE_DAILY_NEURON_BUDGET;
      process.env.CLOUDFLARE_DAILY_NEURON_BUDGET = "100";
      try {
        const attempts = await Promise.all(Array.from({length: 100}, (_, i) =>
          reserveCloudflareRequest(i % 2 ? CLOUDFLARE_GRANITE_MODEL : CLOUDFLARE_GEMMA_MODEL, 250, 150)));
        const allowed = attempts.filter(r => r.allowed);
        expect(allowed.length).toBeGreaterThan(0);
        expect(allowed.length).toBeLessThan(100);
        const total = allowed.reduce((sum, r) => sum + r.cloudflareReservedMicro, 0);
        expect(total).toBeLessThanOrEqual(100_000_000);
        expect((await getProviderQuotaSummary(1)).find(row => row.providerKey === CLOUDFLARE_NEURON_LEDGER)?.neuronsReserved).toBe(total / 1_000_000);
        const first = attempts.findIndex(r => r.allowed);
        const model = first % 2 ? CLOUDFLARE_GRANITE_MODEL : CLOUDFLARE_GEMMA_MODEL;
        await settleCloudflareUsage(model, attempts[first], 250, 100);
        expect((await getProviderQuotaSummary(1)).find(row => row.providerKey === CLOUDFLARE_NEURON_LEDGER)?.neuronsReserved)
          .toBe((total - attempts[first].cloudflareReservedMicro + cloudflareMicroNeurons(model, 250, 100)!) / 1_000_000);
      } finally { if (old === undefined) delete process.env.CLOUDFLARE_DAILY_NEURON_BUDGET; else process.env.CLOUDFLARE_DAILY_NEURON_BUDGET = old; }
    });

    it("providers without a cap are not reserved (no row is written; tracking records them after the call)", async () => {
      process.env.AI_PROVIDER_LIMITS = "{}";
      __setProviderQuotaExecutorForTests(exec);
      expect(await reserveProviderRequest("test:uncapped", 100)).toMatchObject({ allowed: true, reserved: false });
      expect(await getProviderQuotaSummary(1)).toHaveLength(0);
    });

    it("a new UTC day starts a fresh budget (yesterday's row does not count)", async () => {
      process.env.AI_PROVIDER_LIMITS = JSON.stringify({ "test:d": { rpd: 2 } });
      __setProviderQuotaExecutorForTests(exec);
      await q("INSERT INTO aiProviderQuota (providerKey, dayKey, requests) VALUES ('test:d', CAST(DATE_FORMAT(UTC_TIMESTAMP() - INTERVAL 1 DAY, '%Y%m%d') AS UNSIGNED), 999)");
      expect((await reserveProviderRequest("test:d", 1)).allowed).toBe(true);
      expect((await reserveProviderRequest("test:d", 1)).allowed).toBe(true);
      expect((await reserveProviderRequest("test:d", 1)).allowed).toBe(false);
    });

    it("a database error fails OPEN for the provider cap only (per-user limits stay fail-closed)", async () => {
      process.env.AI_PROVIDER_LIMITS = JSON.stringify({ "test:e": { rpd: 1 } });
      __setProviderQuotaExecutorForTests({ run: async () => { throw new Error("connection lost"); } });
      expect(await reserveProviderRequest("test:e", 1)).toMatchObject({ allowed: true, reserved: false, reason: "unavailable" });
    });
  });

  describe("statement budget (database resource review)", () => {
    const keys = ["RATE_LIMIT_BACKEND", "GROQ_API_KEYS", "GROQ_API_KEY", "GEMINI_API_KEYS", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "BUILT_IN_FORGE_API_KEY", "AI_PROVIDER_TRACKING", "RATE_LIMIT_AICHAT_MINUTE", "RATE_LIMIT_AICHAT_DAY", "RATE_LIMIT_AITOKENS_DAY", "RATE_LIMIT_API_MINUTE"];
    const saved: Record<string, string | undefined> = {};
    beforeAll(() => { for (const k of keys) saved[k] = process.env[k]; });
    afterAll(() => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } vi.restoreAllMocks(); });

    it("a steady-state authenticated API call and a complete AI chat request use a small, bounded number of statements", async () => {
      for (const k of ["RATE_LIMIT_AICHAT_MINUTE", "RATE_LIMIT_AICHAT_DAY", "RATE_LIMIT_AITOKENS_DAY", "RATE_LIMIT_API_MINUTE"]) delete process.env[k]; // production defaults, not overrides leaked by earlier tests
      Object.assign(process.env, { RATE_LIMIT_BACKEND: "database", GROQ_API_KEYS: "gsk_testkey_1234567890", GROQ_API_KEY: "", GEMINI_API_KEYS: "", GEMINI_API_KEY: "", OPENROUTER_API_KEY: "", BUILT_IN_FORGE_API_KEY: "", AI_PROVIDER_TRACKING: "true" });
      vi.resetModules();
      const log: string[] = [];
      const counting: SqlExecutor = { run: async (sql, params) => { log.push(sql.replace(/\s+/g, " ").trim().split(" ")[0].toUpperCase() + " " + (/`(\w+)`/.exec(sql)?.[1] ?? "")); return exec.run(sql, params); } };
      const rl = await import("./rateLimit"); const pq = await import("./providerQuota"); const gate = await import("./enforce");
      const ctx = await import("./requestContext"); const llm = await import("../_core/llm");
      rl.__resetRateLimitForTests(); rl.__setRateLimitExecutorForTests(counting); pq.__setProviderQuotaExecutorForTests(counting);
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input).includes(".hf.space")) return new Response("down", { status: 503 });
        const model = (JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model;
        return new Response(JSON.stringify({ id: "x", created: 1, model, usage: { prompt_tokens: 700, completion_tokens: 500, total_tokens: 1200 }, choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });
      });
      const oneAiRequest = async (prompt: string) => {
        await rl.checkRateLimit({ policy: "api", identity: "u:900" }); // tRPC middleware
        const g = await gate.rateLimitGate("aiChat", "u:900", { concurrency: true }); // token pre-check + per-user windows + lease
        if (!g.allowed) throw new Error("unexpected denial");
        try { await ctx.runWithUser(900, () => llm.invokeLLM({ messages: [{ role: "user", content: prompt }], maxTokens: 50 })); } finally { await g.release(); }
      };
      const measure = async (fn: () => Promise<unknown>) => { log.length = 0; await fn(); return [...log]; };

      const firstApi = await measure(() => rl.checkRateLimit({ policy: "api", identity: "u:901" }));
      const steadyApi = await measure(() => rl.checkRateLimit({ policy: "api", identity: "u:901" }));
      const firstAi = await measure(() => oneAiRequest("budget prompt one"));
      const steadyAi = await measure(() => oneAiRequest("budget prompt two"));
      const summary = { firstApi: firstApi.length, steadyApi: steadyApi.length, firstAi: firstAi.length, steadyAi: steadyAi.length, steadyAiStatements: steadyAi };
      console.log("STATEMENT_BUDGET " + JSON.stringify(summary));
      expect(steadyApi).toHaveLength(1);                 // one atomic UPDATE per authenticated API call
      expect(steadyAi.length).toBeLessThanOrEqual(8);    // limiter + provider quota + token accounting for a complete AI request
      expect(firstAi.filter(s => !s.startsWith("CREATE")).length).toBeLessThanOrEqual(24); // measured 20: first request of a window/day also creates its rows (CREATE TABLE = dev-only auto-migrate, never in production)
      expect(steadyAi.filter(s => /^(INSERT IGNORE|CREATE)/.test(s))).toHaveLength(0); // no DDL / row-creation churn in steady state
    });
  });

  describe("maintenance cleanup", () => {
    it("removes aged aiRequests / usageCounters / providerQuota rows and expired limiter rows, keeps recent ones", async () => {
      await q("INSERT INTO users (id, openId, role) VALUES (9001, 'supabase:cleanup-test', 'user') ON DUPLICATE KEY UPDATE openId = openId");
      await q("DELETE FROM aiRequests"); await q("DELETE FROM usageCounters");
      await q("INSERT INTO aiRequests (userId, feature, status, createdAt) VALUES (9001, 'chat', 'complete', UTC_TIMESTAMP() - INTERVAL 200 DAY), (9001, 'chat', 'complete', UTC_TIMESTAMP() - INTERVAL 1 DAY)");
      await q("INSERT INTO usageCounters (userId, periodKey, chatRequests) VALUES (9001, '2020-01', 5), (9001, ?, 7)", [new Date().toISOString().slice(0, 7)]);
      await q("INSERT INTO aiProviderQuota (providerKey, dayKey, requests) VALUES ('old:model', 20200101, 3), ('new:model', CAST(DATE_FORMAT(UTC_TIMESTAMP(), '%Y%m%d') AS UNSIGNED), 4)");
      await consume([m], "expired");
      await q("UPDATE rateLimitCounters SET expiresAt = 1");
      const result = await runCleanup(exec);
      expect(result).toMatchObject({ rateLimitCounters: 1, aiRequests: 1, usageCounters: 1, aiProviderQuota: 1 });
      expect((await q("SELECT COUNT(*) AS n FROM aiRequests"))[0].n).toBe(1);
      expect((await q("SELECT COUNT(*) AS n FROM usageCounters"))[0].n).toBe(1);
      expect((await q("SELECT COUNT(*) AS n FROM aiProviderQuota"))[0].n).toBe(1);
      await q("DELETE FROM aiRequests"); await q("DELETE FROM usageCounters"); await q("DELETE FROM users WHERE id = 9001");
    });
  });
});

describe("backend selection (no database needed)", () => {
  const base = { VERCEL: undefined, NODE_ENV: "test" } as NodeJS.ProcessEnv;
  it("production NEVER uses in-memory counters, even when asked to", () => {
    expect(resolveBackend({ NODE_ENV: "production" } as any)).toBe("database");
    expect(resolveBackend({ NODE_ENV: "production", RATE_LIMIT_BACKEND: "memory" } as any)).toBe("database");
    expect(resolveBackend({ VERCEL: "1", RATE_LIMIT_BACKEND: "memory" } as any)).toBe("database");
    expect(resolveBackend({ VERCEL: "1" } as any)).toBe("database");
    expect(resolveBackend({ NODE_ENV: "production", RATE_LIMIT_BACKEND: "bogus" } as any)).toBe("database");
  });
  it("redis is an explicit opt-in that needs credentials", () => {
    expect(resolveBackend({ NODE_ENV: "production", RATE_LIMIT_BACKEND: "redis" } as any)).toBe("database");
    expect(resolveBackend({ NODE_ENV: "production", RATE_LIMIT_BACKEND: "redis", UPSTASH_REDIS_REST_URL: "https://r", UPSTASH_REDIS_REST_TOKEN: "t" } as any)).toBe("redis");
    expect(resolveBackend({ NODE_ENV: "production", UPSTASH_REDIS_REST_URL: "https://r", UPSTASH_REDIS_REST_TOKEN: "t" } as any)).toBe("database");
  });
  it("development defaults to memory but can exercise the database store", () => {
    expect(resolveBackend(base)).toBe("memory");
    expect(resolveBackend({ ...base, RATE_LIMIT_BACKEND: "database" })).toBe("database");
  });
});
