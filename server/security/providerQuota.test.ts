import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "./rateLimitStores";

/**
 * llm.ts <-> shared AI provider quota tracking (no network, no database): a fake SQL executor stands in for the
 * database, fetch is mocked. Checks usage tracking, 429 cooldowns shared across "instances", skip-while-cooling,
 * the "all cooling => try anyway" safety net, and per-user daily token charging.
 */

const ENV_RESET: Record<string, string> = {
  GROQ_API_KEYS: "gsk_testkey_1234567890", GROQ_API_KEY: "", GEMINI_API_KEYS: "", GEMINI_API_KEY: "",
  OPENROUTER_API_KEY: "", BUILT_IN_FORGE_API_KEY: "", RATE_LIMIT_AITOKENS_DAY: "10", AI_PROVIDER_TRACKING: "true",
};
const saved: Record<string, string | undefined> = {};

function fakeDatabase() {
  const writes: { sql: string; params: unknown[] }[] = [];
  const cooldowns = new Map<string, number>(); // providerKey -> cooldownUntil (unix seconds)
  const exhausted = new Set<string>(); // providers whose daily cap is already used up (the conditional UPDATE matches 0 rows)
  const reservations: string[] = [];
  const exec: SqlExecutor = {
    async run(sql, params = []) {
      const s = sql.replace(/\s+/g, " ");
      if (/^CREATE TABLE/i.test(s)) return { affectedRows: 0, rows: [] };
      if (/^INSERT IGNORE INTO `aiProviderQuota`/i.test(s)) return { affectedRows: 1, rows: [] };
      if (/^UPDATE `aiProviderQuota` SET `requests` = `requests` \+ 1/i.test(s)) {
        if (exhausted.has(String(params[0]))) return { affectedRows: 0, rows: [] };
        reservations.push(String(params[0]));
        return { affectedRows: 1, rows: [] };
      }
      if (/^SELECT `requests` FROM `aiProviderQuota`/i.test(s)) return { affectedRows: 0, rows: [{ requests: 950 }] };
      if (/^SELECT `providerKey`, MAX\(`cooldownUntil`\)/i.test(s)) {
        const now = Math.floor(Date.now() / 1000);
        return { affectedRows: 0, rows: [...cooldowns].filter(([, until]) => until > now).map(([providerKey, cu]) => ({ providerKey, cu })) };
      }
      if (/INSERT INTO `aiProviderQuota`/i.test(s)) {
        writes.push({ sql: s, params });
        const m = /UNIX_TIMESTAMP\(\) \+ (\d+)\)/.exec(s);
        if (m && /cooldownUntil/.test(s) && /`rateLimited`/.test(s)) cooldowns.set(String(params[0]), Math.floor(Date.now() / 1000) + Number(m[1]));
      }
      return { affectedRows: 1, rows: [] };
    },
  };
  return { exec, writes, cooldowns, exhausted, reservations };
}

const ok = (model: string) => new Response(JSON.stringify({
  id: "x", created: 1, model, usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
}), { status: 200, headers: { "content-type": "application/json" } });

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV_RESET)) { saved[k] = process.env[k]; process.env[k] = v; }
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

async function load(db: ReturnType<typeof fakeDatabase>) {
  const quota = await import("./providerQuota");
  quota.__setProviderQuotaExecutorForTests(db.exec);
  const llm = await import("../_core/llm");
  const ctx = await import("./requestContext");
  const rl = await import("./rateLimit");
  rl.__resetRateLimitForTests();
  return { quota, llm, ctx, rl };
}

function mockFetch(order: string[], behaviour: (model: string) => Response) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes(".hf.space")) return new Response("down", { status: 503 });
    const model = (JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "";
    order.push(model);
    return behaviour(model);
  });
}

describe("AI provider quota integration", () => {
  it("tracks usage, puts a 429 provider on a shared cooldown, and charges the caller's token budget", async () => {
    const db = fakeDatabase();
    const { llm, ctx, rl } = await load(db);
    const order: string[] = [];
    mockFetch(order, model => (model === "openai/gpt-oss-20b" ? new Response("quota", { status: 429, headers: { "retry-after": "120" } }) : ok(model)));

    const result = await ctx.runWithUser(5, () => llm.invokeLLM({ messages: [{ role: "user", content: "first prompt" }], maxTokens: 50 }));
    expect(result.choices[0].message.content).toBe("hello");
    // the long Retry-After made it fail over immediately (no 30 s backoff sleeps) and gpt-oss-20b was only tried once
    expect(order).toEqual(["openai/gpt-oss-20b", "qwen/qwen3.8-27b"]);

    const limited = db.writes.find(w => w.params[0] === "groq:openai/gpt-oss-20b");
    expect(limited?.sql).toContain("`rateLimited`");
    expect(db.cooldowns.get("groq:openai/gpt-oss-20b")! - Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(100);
    const used = db.writes.find(w => w.params[0] === "groq:qwen/qwen3.8-27b");
    expect(used?.sql).toContain("`requests` + 1");
    expect(used?.sql).toMatch(/VALUES \(\?, [^)]*\), 1, 7, 5\)|1, 7, 5\)/);

    // 12 tokens charged to user 5; the daily budget in this test is 10 -> the pre-check now denies
    expect(await rl.checkRateLimit({ policy: "aiTokens", identity: "u:5", cost: 0 })).toMatchObject({ allowed: false });
    expect((await rl.checkRateLimit({ policy: "aiTokens", identity: "u:6", cost: 0 })).allowed).toBe(true);
  });

  it("ENFORCEMENT: a provider at its daily cap is never called (reservation happens BEFORE the external request)", async () => {
    const db = fakeDatabase();
    db.exhausted.add("groq:openai/gpt-oss-20b");
    const { llm } = await load(db);
    const order: string[] = [];
    const fetchSpy = mockFetch(order, model => ok(model));
    const result = await llm.invokeLLM({ messages: [{ role: "user", content: "capped prompt" }], maxTokens: 50 });
    expect(result.choices[0].message.content).toBe("hello");
    expect(order).not.toContain("openai/gpt-oss-20b"); // zero requests reached the capped provider
    expect(order[0]).toBe("qwen/qwen3.8-27b");
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("ENFORCEMENT: reservation is made before the call; a reserved call's usage is settled, not double counted", async () => {
    const db = fakeDatabase();
    const { llm } = await load(db);
    const order: string[] = [];
    let reservedBeforeFetch = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).includes(".hf.space")) return new Response("down", { status: 503 });
      reservedBeforeFetch = db.reservations.includes("groq:openai/gpt-oss-20b");
      order.push((JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "");
      return ok("openai/gpt-oss-20b");
    });
    await llm.invokeLLM({ messages: [{ role: "user", content: "reserve prompt" }], maxTokens: 50 });
    expect(reservedBeforeFetch).toBe(true);
    expect(db.writes.some(w => /`requests` = `requests` \+ 1/.test(w.sql) && /INSERT INTO/.test(w.sql) && w.params[0] === "groq:openai/gpt-oss-20b")).toBe(false);
  });

  it("another instance (fresh cache, same database) skips the cooling provider", async () => {
    const db = fakeDatabase();
    db.cooldowns.set("groq:openai/gpt-oss-20b", Math.floor(Date.now() / 1000) + 600);
    const { llm } = await load(db);
    const order: string[] = [];
    mockFetch(order, model => ok(model));
    await llm.invokeLLM({ messages: [{ role: "user", content: "second prompt" }], maxTokens: 50 });
    expect(order).toEqual(["qwen/qwen3.8-27b"]);
  });

  it("cooling providers are tried LAST, never dropped (no silent dead end when everything else fails)", async () => {
    const db = fakeDatabase();
    const until = Math.floor(Date.now() / 1000) + 600;
    for (const m of ["openai/gpt-oss-20b", "qwen/qwen3.8-27b", "openai/gpt-oss-120b"]) db.cooldowns.set(`groq:${m}`, until);
    const { llm } = await load(db);
    const order: string[] = [];
    mockFetch(order, model => ok(model));
    const result = await llm.invokeLLM({ messages: [{ role: "user", content: "third prompt" }], maxTokens: 50 });
    expect(result.choices[0].message.content).toBe("hello");
    expect(order[0]).toBe("openai/gpt-oss-20b");
  });

  it("a failing database never breaks an AI response (accounting is best-effort)", async () => {
    const db = fakeDatabase();
    const { llm, quota } = await load(db);
    quota.__setProviderQuotaExecutorForTests({ run: async () => { throw new Error("db down"); } });
    mockFetch([], model => ok(model));
    const result = await llm.invokeLLM({ messages: [{ role: "user", content: "fourth prompt" }], maxTokens: 50 });
    expect(result.choices[0].message.content).toBe("hello");
  });
});

describe("provider helpers", () => {
  it("providerKeyFor groups Gemini keys into one provider and parseRetryAfterSeconds clamps", async () => {
    const quota = await import("./providerQuota");
    expect(quota.providerKeyFor({ name: "Groq (openai/gpt-oss-20b)", model: "openai/gpt-oss-20b" })).toBe("groq:openai/gpt-oss-20b");
    expect(quota.providerKeyFor({ name: "Gemini (Key #2 - gemma-4-31b-it)", model: "gemma-4-31b-it" })).toBe("gemini:gemma-4-31b-it");
    expect(quota.parseRetryAfterSeconds("120")).toBe(120);
    expect(quota.parseRetryAfterSeconds("1")).toBe(10);
    expect(quota.parseRetryAfterSeconds("999999")).toBe(21600);
    expect(quota.parseRetryAfterSeconds(null)).toBe(60);
    expect(quota.parseRetryAfterSeconds("garbage")).toBe(60);
    expect(quota.parseRetryAfterSeconds(new Date(Date.now() + 90_000).toUTCString())).toBeGreaterThanOrEqual(80);
  });
});
