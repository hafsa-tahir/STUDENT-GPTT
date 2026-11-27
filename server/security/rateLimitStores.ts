import { createHash, randomUUID } from "node:crypto";

/**
 * Rate-limit storage backends.
 *  - DatabaseStore (production default): MySQL/TiDB, atomic conditional UPDATEs, DB-side clock, no in-process state.
 *  - RedisStore (optional, RATE_LIMIT_BACKEND=redis): Upstash REST.
 *  - MemoryStore (development/tests ONLY; never selected in production).
 * See security/RATE_LIMITING_DESIGN.md.
 */

export interface WindowSpec { name: string; limit: number; windowSec: number }

export interface ConsumeInput {
  policy: string;
  /** sha256 of the identity; raw ids / IPs / e-mails never reach a store. */
  identityHash: string;
  windows: WindowSpec[];
  /** Units to consume when admitted (1 per request, N tokens). 0 = check only, nothing is written. */
  cost: number;
}

export interface ConsumeOutcome {
  allowed: boolean;
  retryAfterSec: number;
  limit: number;
  /** Remaining units in the tightest window, or -1 when the backend does not compute it (database). */
  remaining: number;
  windowName?: string;
}

export interface SlotLease { acquired: boolean; release(): Promise<void> }

export interface RateLimitStore {
  readonly kind: "database" | "redis" | "memory";
  consume(input: ConsumeInput): Promise<ConsumeOutcome>;
  /** Unconditional increment (used to charge token usage after an AI call completes). */
  add(input: { policy: string; identityHash: string; windows: WindowSpec[]; amount: number }): Promise<void>;
  acquireSlot(input: { policy: string; identityHash: string; max: number; ttlSec: number }): Promise<SlotLease>;
}

const NO_LEASE: SlotLease = { acquired: false, release: async () => undefined };

function assertSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid ${label}`);
  return value;
}

function validateWindows(windows: WindowSpec[]): void {
  if (windows.length < 1 || windows.length > 3) throw new Error("1 to 3 windows are supported");
  for (const w of windows) {
    assertSafeInt(w.limit, "limit");
    if (assertSafeInt(w.windowSec, "windowSec") < 1) throw new Error("invalid windowSec");
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* SQL executor abstraction                                                                         */
/* ------------------------------------------------------------------------------------------------ */

export interface SqlResult { affectedRows: number; rows: Record<string, any>[] }
export interface SqlExecutor { run(sql: string, params?: unknown[]): Promise<SqlResult> }

/** DDL kept identical (columns) to drizzle/0006_*.sql; a test guards against drift. Used for dev auto-create only. */
export const RATE_LIMIT_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS \`rateLimitCounters\` (
    \`bucketKey\` varchar(64) NOT NULL,
    \`policy\` varchar(32) NOT NULL,
    \`w0Start\` bigint NOT NULL DEFAULT 0,
    \`w0Count\` int NOT NULL DEFAULT 0,
    \`w1Start\` bigint NOT NULL DEFAULT 0,
    \`w1Count\` int NOT NULL DEFAULT 0,
    \`w2Start\` bigint NOT NULL DEFAULT 0,
    \`w2Count\` int NOT NULL DEFAULT 0,
    \`expiresAt\` bigint NOT NULL,
    PRIMARY KEY (\`bucketKey\`),
    KEY \`rate_limit_counters_expires_idx\` (\`expiresAt\`)
  )`,
  `CREATE TABLE IF NOT EXISTS \`rateLimitSlots\` (
    \`bucketKey\` varchar(64) NOT NULL,
    \`slot\` int NOT NULL,
    \`token\` varchar(36),
    \`expiresAtMs\` bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (\`bucketKey\`, \`slot\`),
    KEY \`rate_limit_slots_expires_idx\` (\`expiresAtMs\`)
  )`,
  `CREATE TABLE IF NOT EXISTS \`aiProviderQuota\` (
    \`providerKey\` varchar(96) NOT NULL,
    \`dayKey\` int NOT NULL,
    \`requests\` int NOT NULL DEFAULT 0,
    \`promptTokens\` bigint NOT NULL DEFAULT 0,
    \`completionTokens\` bigint NOT NULL DEFAULT 0,
    \`rateLimited\` int NOT NULL DEFAULT 0,
    \`cooldownUntil\` bigint NOT NULL DEFAULT 0,
    \`updatedAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (\`providerKey\`, \`dayKey\`)
  )`,
];

/* ------------------------------------------------------------------------------------------------ */
/* DatabaseStore                                                                                    */
/* ------------------------------------------------------------------------------------------------ */

const bucketOf = (policy: string, identityHash: string) => createHash("sha256").update(`${policy}:${identityHash}`).digest("hex");

export class DatabaseStore implements RateLimitStore {
  readonly kind = "database" as const;
  private schemaReady: Promise<void> | null = null;

  /**
   * @param autoCreate create the tables with `CREATE TABLE IF NOT EXISTS` on first use. Intended for development.
   *        In production apply drizzle migration 0006 instead (least-privilege DB users have no DDL rights).
   */
  constructor(private readonly exec: SqlExecutor, private readonly options: { autoCreate?: boolean } = {}) {}

  private async ensureSchema(): Promise<void> {
    if (!this.options.autoCreate) return;
    this.schemaReady ??= (async () => {
      for (const ddl of RATE_LIMIT_DDL) await this.exec.run(ddl, []);
    })().catch(error => {
      this.schemaReady = null;
      throw error;
    });
    await this.schemaReady;
  }

  /** Window index according to the DATABASE clock (instance clocks never matter). */
  private static cur(windowSec: number): string {
    return `(UNIX_TIMESTAMP() DIV ${assertSafeInt(windowSec, "windowSec")})`;
  }
  private static eff(i: number, windowSec: number): string {
    return `IF(\`w${i}Start\` = ${DatabaseStore.cur(windowSec)}, \`w${i}Count\`, 0)`;
  }

  async consume(input: ConsumeInput): Promise<ConsumeOutcome> {
    await this.ensureSchema();
    const { windows } = input;
    validateWindows(windows);
    const cost = assertSafeInt(input.cost, "cost");
    const bucketKey = bucketOf(input.policy, input.identityHash);
    const maxWindow = Math.max(...windows.map(w => w.windowSec));
    const expiresExpr = `UNIX_TIMESTAMP() + ${maxWindow + 120}`;

    const readSql = `SELECT ${windows.map((w, i) => `${DatabaseStore.eff(i, w.windowSec)} AS c${i}`).join(", ")}, UNIX_TIMESTAMP() AS nowSec FROM \`rateLimitCounters\` WHERE \`bucketKey\` = ?`;
    const evaluate = (row: Record<string, any> | undefined): ConsumeOutcome & { blocked: boolean } => {
      const nowSec = Number(row?.nowSec ?? Math.floor(Date.now() / 1000));
      let blockedWindow: { w: WindowSpec; retry: number } | null = null;
      windows.forEach((w, i) => {
        const count = Number(row?.[`c${i}`] ?? 0);
        if (count >= w.limit) {
          const retry = Math.max(1, (Math.floor(nowSec / w.windowSec) + 1) * w.windowSec - nowSec);
          if (!blockedWindow || retry > blockedWindow.retry) blockedWindow = { w, retry };
        }
      });
      if (blockedWindow) {
        const b = blockedWindow as { w: WindowSpec; retry: number };
        return { allowed: false, blocked: true, retryAfterSec: b.retry, limit: b.w.limit, remaining: 0, windowName: b.w.name };
      }
      return { allowed: true, blocked: false, retryAfterSec: 0, limit: windows[0].limit, remaining: -1 };
    };

    // Check-only: a plain read, nothing is written.
    if (cost === 0) {
      const { rows } = await this.exec.run(readSql, [bucketKey]);
      const outcome = evaluate(rows[0]);
      return { allowed: outcome.allowed, retryAfterSec: outcome.retryAfterSec, limit: outcome.limit, remaining: outcome.remaining, windowName: outcome.windowName };
    }

    // One ATOMIC conditional UPDATE: increments every window only if EVERY window is below its limit.
    // Count assignments come first (they read the OLD window starts), then the starts are advanced.
    const setCounts = windows.map((w, i) => `\`w${i}Count\` = ${DatabaseStore.eff(i, w.windowSec)} + ${cost}`);
    const setStarts = windows.map((w, i) => `\`w${i}Start\` = ${DatabaseStore.cur(w.windowSec)}`);
    const conditions = windows.map((w, i) => `${DatabaseStore.eff(i, w.windowSec)} < ${w.limit}`);
    const updateSql = `UPDATE \`rateLimitCounters\` SET ${[...setCounts, ...setStarts, `\`expiresAt\` = ${expiresExpr}`].join(", ")} WHERE \`bucketKey\` = ? AND ${conditions.join(" AND ")}`;

    for (let attempt = 0; attempt < 3; attempt++) {
      const updated = await this.exec.run(updateSql, [bucketKey]);
      if (updated.affectedRows >= 1) {
        if (Math.random() < 0.005) void this.cleanup(100).catch(() => undefined); // opportunistic, best-effort
        return { allowed: true, retryAfterSec: 0, limit: windows[0].limit, remaining: -1 };
      }
      const { rows } = await this.exec.run(readSql, [bucketKey]);
      if (rows.length === 0) {
        // first request for this bucket: create the row (idempotent), then retry the conditional UPDATE
        await this.exec.run(
          `INSERT IGNORE INTO \`rateLimitCounters\` (\`bucketKey\`, \`policy\`, \`expiresAt\`) VALUES (?, ?, ${expiresExpr})`,
          [bucketKey, input.policy.slice(0, 32)]
        );
        continue;
      }
      const outcome = evaluate(rows[0]);
      if (outcome.blocked) {
        return { allowed: false, retryAfterSec: outcome.retryAfterSec, limit: outcome.limit, remaining: 0, windowName: outcome.windowName };
      }
      // not blocked any more: the window rolled over between our UPDATE and SELECT -> retry
    }
    return { allowed: false, retryAfterSec: 1, limit: windows[0].limit, remaining: 0, windowName: windows[0].name };
  }

  async add(input: { policy: string; identityHash: string; windows: WindowSpec[]; amount: number }): Promise<void> {
    await this.ensureSchema();
    const { windows } = input;
    validateWindows(windows);
    const amount = assertSafeInt(Math.ceil(input.amount), "amount");
    if (amount === 0) return;
    const bucketKey = bucketOf(input.policy, input.identityHash);
    const maxWindow = Math.max(...windows.map(w => w.windowSec));
    const cols = windows.flatMap((_, i) => [`\`w${i}Start\``, `\`w${i}Count\``]);
    const vals = windows.flatMap(w => [DatabaseStore.cur(w.windowSec), String(amount)]);
    const dupCounts = windows.map((w, i) => `\`w${i}Count\` = ${DatabaseStore.eff(i, w.windowSec)} + ${amount}`);
    const dupStarts = windows.map((w, i) => `\`w${i}Start\` = ${DatabaseStore.cur(w.windowSec)}`);
    await this.exec.run(
      `INSERT INTO \`rateLimitCounters\` (\`bucketKey\`, \`policy\`, ${cols.join(", ")}, \`expiresAt\`) VALUES (?, ?, ${vals.join(", ")}, UNIX_TIMESTAMP() + ${maxWindow + 120})
       ON DUPLICATE KEY UPDATE ${[...dupCounts, ...dupStarts, `\`expiresAt\` = UNIX_TIMESTAMP() + ${maxWindow + 120}`].join(", ")}`,
      [bucketKey, input.policy.slice(0, 32)]
    );
  }

  async acquireSlot(input: { policy: string; identityHash: string; max: number; ttlSec: number }): Promise<SlotLease> {
    await this.ensureSchema();
    const max = assertSafeInt(input.max, "max");
    const ttlMs = assertSafeInt(input.ttlSec, "ttlSec") * 1000;
    const bucketKey = bucketOf(input.policy, input.identityHash);
    const token = randomUUID();
    const nowMs = "FLOOR(UNIX_TIMESTAMP(NOW(3)) * 1000)";

    // Each slot is a row; a slot is free when its lease has expired. The UPDATE is conditional on the slot being
    // free, so two concurrent requests can never take the same slot (row lock + re-evaluated WHERE).
    const tryAcquire = async (): Promise<boolean> => {
      for (let slot = 0; slot < max; slot++) {
        const r = await this.exec.run(
          `UPDATE \`rateLimitSlots\` SET \`token\` = ?, \`expiresAtMs\` = ${nowMs} + ${ttlMs} WHERE \`bucketKey\` = ? AND \`slot\` = ? AND \`expiresAtMs\` < ${nowMs}`,
          [token, bucketKey, slot]
        );
        if (r.affectedRows >= 1) return true;
      }
      return false;
    };

    let acquired = await tryAcquire();
    if (!acquired) {
      const rows = Array.from({ length: max }, (_, slot) => `(?, ${slot}, NULL, 0)`).join(", ");
      const inserted = await this.exec.run(
        `INSERT IGNORE INTO \`rateLimitSlots\` (\`bucketKey\`, \`slot\`, \`token\`, \`expiresAtMs\`) VALUES ${rows}`,
        Array.from({ length: max }, () => bucketKey)
      );
      if (inserted.affectedRows > 0) acquired = await tryAcquire(); // rows were missing; otherwise the slots are genuinely busy
    }
    if (!acquired) return NO_LEASE;

    let released = false;
    return {
      acquired: true,
      release: async () => {
        if (released) return;
        released = true;
        try {
          // token-scoped: can only ever free OUR lease, never someone else's; idempotent
          await this.exec.run("UPDATE `rateLimitSlots` SET `token` = NULL, `expiresAtMs` = 0 WHERE `bucketKey` = ? AND `token` = ?", [bucketKey, token]);
        } catch {
          // the TTL reclaims the slot automatically
        }
      },
    };
  }

  /** Deletes expired counters and idle slots. Safe to run at any time and by many instances at once. */
  async cleanup(limit = 1000): Promise<{ counters: number; slots: number }> {
    const n = Math.max(1, Math.min(10_000, Math.floor(limit)));
    const counters = await this.exec.run(`DELETE FROM \`rateLimitCounters\` WHERE \`expiresAt\` < UNIX_TIMESTAMP() LIMIT ${n}`, []);
    const slots = await this.exec.run(`DELETE FROM \`rateLimitSlots\` WHERE \`expiresAtMs\` < FLOOR(UNIX_TIMESTAMP(NOW(3)) * 1000) - 3600000 LIMIT ${n}`, []);
    return { counters: counters.affectedRows, slots: slots.affectedRows };
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* MemoryStore (development / tests only)                                                           */
/* ------------------------------------------------------------------------------------------------ */

const MAX_MEM_KEYS = 10_000;

export class MemoryStore implements RateLimitStore {
  readonly kind = "memory" as const;
  private counters = new Map<string, { windows: { start: number; count: number }[]; expiresAt: number }>();
  private slots = new Map<string, { token: string | null; expiresAtMs: number }[]>();

  reset(): void {
    this.counters.clear();
    this.slots.clear();
  }

  private prune(nowSec: number): void {
    for (const [key, row] of this.counters) if (row.expiresAt <= nowSec) this.counters.delete(key);
    while (this.counters.size > MAX_MEM_KEYS) {
      const first = this.counters.keys().next().value;
      if (first === undefined) break;
      this.counters.delete(first);
    }
  }

  async consume(input: ConsumeInput): Promise<ConsumeOutcome> {
    validateWindows(input.windows);
    const { windows } = input;
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.counters.size >= MAX_MEM_KEYS) this.prune(nowSec);
    const key = `${input.policy}:${input.identityHash}`;
    const row = this.counters.get(key) ?? { windows: windows.map(() => ({ start: 0, count: 0 })), expiresAt: 0 };
    const eff = windows.map((w, i) => {
      const cur = Math.floor(nowSec / w.windowSec);
      const state = row.windows[i];
      return { cur, count: state && state.start === cur ? state.count : 0 };
    });
    let blocked: { w: WindowSpec; retry: number } | null = null;
    windows.forEach((w, i) => {
      if (eff[i].count >= w.limit) {
        const retry = Math.max(1, (eff[i].cur + 1) * w.windowSec - nowSec);
        if (!blocked || retry > blocked.retry) blocked = { w, retry };
      }
    });
    if (blocked) {
      const b = blocked as { w: WindowSpec; retry: number };
      return { allowed: false, retryAfterSec: b.retry, limit: b.w.limit, remaining: 0, windowName: b.w.name };
    }
    if (input.cost > 0) {
      row.windows = windows.map((_, i) => ({ start: eff[i].cur, count: eff[i].count + input.cost }));
      row.expiresAt = nowSec + Math.max(...windows.map(w => w.windowSec)) + 120;
      this.counters.set(key, row);
    }
    let remaining = Infinity;
    windows.forEach((w, i) => { remaining = Math.min(remaining, Math.max(0, w.limit - eff[i].count - input.cost)); });
    return { allowed: true, retryAfterSec: 0, limit: windows[0].limit, remaining: Number.isFinite(remaining) ? remaining : 0 };
  }

  async add(input: { policy: string; identityHash: string; windows: WindowSpec[]; amount: number }): Promise<void> {
    validateWindows(input.windows);
    const nowSec = Math.floor(Date.now() / 1000);
    const key = `${input.policy}:${input.identityHash}`;
    const row = this.counters.get(key) ?? { windows: input.windows.map(() => ({ start: 0, count: 0 })), expiresAt: 0 };
    row.windows = input.windows.map((w, i) => {
      const cur = Math.floor(nowSec / w.windowSec);
      const state = row.windows[i];
      return { start: cur, count: (state && state.start === cur ? state.count : 0) + Math.ceil(input.amount) };
    });
    row.expiresAt = nowSec + Math.max(...input.windows.map(w => w.windowSec)) + 120;
    this.counters.set(key, row);
  }

  async acquireSlot(input: { policy: string; identityHash: string; max: number; ttlSec: number }): Promise<SlotLease> {
    const key = `${input.policy}:${input.identityHash}`;
    const nowMs = Date.now();
    const slots = this.slots.get(key) ?? Array.from({ length: input.max }, () => ({ token: null as string | null, expiresAtMs: 0 }));
    this.slots.set(key, slots);
    const token = randomUUID();
    const slot = slots.find(s => s.expiresAtMs < nowMs);
    if (!slot) return NO_LEASE;
    slot.token = token;
    slot.expiresAtMs = nowMs + input.ttlSec * 1000;
    let released = false;
    return {
      acquired: true,
      release: async () => {
        if (released) return;
        released = true;
        const mine = slots.find(s => s.token === token);
        if (mine) { mine.token = null; mine.expiresAtMs = 0; }
      },
    };
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* RedisStore (optional; Upstash REST). Counts every attempt (denied requests also consume), by design.  */
/* ------------------------------------------------------------------------------------------------ */

const REDIS_TIMEOUT_MS = 2000;

export class RedisStore implements RateLimitStore {
  readonly kind = "redis" as const;
  constructor(private readonly cfg: { url: string; token: string }, private readonly fetchImpl: typeof fetch = fetch) {}

  private async multi(cmds: (string | number)[][]): Promise<any[]> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REDIS_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(`${this.cfg.url}/multi-exec`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.cfg.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(cmds),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`redis http ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data) || data.length !== cmds.length) throw new Error("redis bad response");
      return data.map((d: any) => {
        if (d && d.error) throw new Error(`redis error: ${d.error}`);
        return d?.result;
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async consume(input: ConsumeInput): Promise<ConsumeOutcome> {
    validateWindows(input.windows);
    const nowSec = Date.now() / 1000;
    const counts = await Promise.all(
      input.windows.map(async win => {
        const key = `rl:${input.policy}:${win.name}:${input.identityHash}:${Math.floor(nowSec / win.windowSec)}`;
        const r = input.cost > 0
          ? await this.multi([["INCRBY", key, input.cost], ["EXPIRE", key, win.windowSec, "NX"], ["TTL", key]])
          : await this.multi([["GET", key], ["GET", key], ["TTL", key]]);
        const count = Number(r[0] ?? 0);
        const ttl = Number(r[2]);
        if (!Number.isFinite(count)) throw new Error("redis bad count");
        const before = input.cost > 0 ? count - input.cost : count;
        return { win, before, count, ttl: Number.isFinite(ttl) && ttl > 0 ? ttl : win.windowSec };
      })
    );
    let denied: { win: WindowSpec; retry: number } | null = null;
    let remaining = Infinity;
    let tight = counts[0];
    for (const c of counts) {
      const rem = Math.max(0, c.win.limit - c.count);
      if (rem < remaining) { remaining = rem; tight = c; }
      if (c.before >= c.win.limit) {
        const retry = Math.max(1, Math.ceil(c.ttl));
        if (!denied || retry > denied.retry) denied = { win: c.win, retry };
      }
    }
    if (denied) return { allowed: false, retryAfterSec: denied.retry, limit: denied.win.limit, remaining: 0, windowName: denied.win.name };
    return { allowed: true, retryAfterSec: 0, limit: tight.win.limit, remaining: Number.isFinite(remaining) ? remaining : 0, windowName: tight.win.name };
  }

  async add(input: { policy: string; identityHash: string; windows: WindowSpec[]; amount: number }): Promise<void> {
    validateWindows(input.windows);
    const nowSec = Date.now() / 1000;
    await Promise.all(input.windows.map(win => {
      const key = `rl:${input.policy}:${win.name}:${input.identityHash}:${Math.floor(nowSec / win.windowSec)}`;
      return this.multi([["INCRBY", key, Math.ceil(input.amount)], ["EXPIRE", key, win.windowSec, "NX"]]);
    }));
  }

  async acquireSlot(input: { policy: string; identityHash: string; max: number; ttlSec: number }): Promise<SlotLease> {
    const key = `rl:conc:${input.policy}:${input.identityHash}`;
    const decr = async () => {
      const r = await this.multi([["DECR", key]]);
      if (Number(r[0]) < 0) await this.multi([["INCR", key]]);
    };
    const r = await this.multi([["INCR", key], ["EXPIRE", key, input.ttlSec]]);
    const count = Number(r[0]);
    if (!Number.isFinite(count)) throw new Error("redis bad count");
    if (count > input.max) {
      await decr().catch(() => undefined);
      return NO_LEASE;
    }
    let released = false;
    return {
      acquired: true,
      release: async () => {
        if (released) return;
        released = true;
        try { await decr(); } catch { /* safety TTL will reclaim */ }
      },
    };
  }
}

