import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

export type PolicyName =
  | 'api' | 'aiChat' | 'notes' | 'revision' | 'quiz' | 'flashcards' | 'research'
  | 'urlSummary' | 'externalSearch' | 'upload' | 'askDocument' | 'tts' | 'auth' | 'ipUnauthenticated';

export interface WindowDef { name: string; limit: number; windowSec: number }
export interface Policy { windows: WindowDef[]; maxConcurrent?: number; expensive: boolean }

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  limit: number;
  remaining: number;
  windowName?: string;
  reason?: 'limit' | 'backend_unavailable';
}

const MIN = 60, HOUR = 3600, DAY = 86400;
const w = (name: string, limit: number, windowSec: number): WindowDef => ({ name, limit, windowSec });

export const POLICIES: Record<PolicyName, Policy> = {
  api: { windows: [w('minute', 120, MIN)], expensive: false },
  aiChat: { windows: [w('minute', 10, MIN), w('day', 100, DAY)], maxConcurrent: 2, expensive: true },
  notes: { windows: [w('hour', 10, HOUR), w('burst', 3, MIN)], maxConcurrent: 2, expensive: true },
  revision: { windows: [w('hour', 10, HOUR), w('burst', 3, MIN)], maxConcurrent: 2, expensive: true },
  quiz: { windows: [w('hour', 15, HOUR), w('burst', 4, MIN)], maxConcurrent: 2, expensive: true },
  flashcards: { windows: [w('hour', 15, HOUR), w('burst', 4, MIN)], maxConcurrent: 2, expensive: true },
  research: { windows: [w('hour', 10, HOUR), w('burst', 3, MIN)], maxConcurrent: 2, expensive: true },
  urlSummary: { windows: [w('hour', 20, HOUR), w('minute', 5, MIN)], expensive: true },
  externalSearch: { windows: [w('hour', 60, HOUR), w('minute', 10, MIN)], expensive: true },
  upload: { windows: [w('hour', 10, HOUR), w('minute', 3, MIN)], expensive: true },
  askDocument: { windows: [w('hour', 30, HOUR), w('minute', 6, MIN)], maxConcurrent: 2, expensive: true },
  tts: { windows: [w('minute', 20, MIN)], expensive: true },
  auth: { windows: [w('15min', 10, 15 * MIN)], expensive: true },
  ipUnauthenticated: { windows: [w('minute', 60, MIN)], expensive: true },
};

const REDIS_TIMEOUT_MS = 2000;
const CONCURRENCY_TTL_SEC = 120;
const MAX_MEM_KEYS = 10_000;

// ---------- config (lazy) ----------
function redisConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}
const failClosed = () => process.env.RATE_LIMIT_FAIL_CLOSED === 'true';
const disabled = () => process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_DISABLED === 'true';

function effectivePolicy(name: PolicyName): Policy {
  const base = POLICIES[name];
  const windows = base.windows.map((win) => {
    const raw = process.env[`RATE_LIMIT_${name.toUpperCase()}_${win.name.toUpperCase()}`];
    const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
    return Number.isFinite(n) && n > 0 ? { ...win, limit: Math.floor(n) } : win;
  });
  return { ...base, windows };
}

const hashId = (id: string) => createHash('sha256').update(id).digest('hex');

// ---------- in-memory store ----------
const memCounters = new Map<string, { count: number; expiresAt: number }>();

function memPrune(now: number) {
  for (const [k, v] of memCounters) if (v.expiresAt <= now) memCounters.delete(k);
  while (memCounters.size > MAX_MEM_KEYS) {
    const first = memCounters.keys().next().value;
    if (first === undefined) break;
    memCounters.delete(first);
  }
}
function memIncr(key: string, ttlSec: number, now: number, refresh = false): { count: number; ttl: number } {
  if (memCounters.size >= MAX_MEM_KEYS) memPrune(now);
  let e = memCounters.get(key);
  if (!e || e.expiresAt <= now) {
    e = { count: 0, expiresAt: now + ttlSec * 1000 };
  } else if (refresh) e.expiresAt = now + ttlSec * 1000;
  e.count += 1;
  memCounters.set(key, e);
  return { count: e.count, ttl: Math.max(1, Math.ceil((e.expiresAt - now) / 1000)) };
}

// ---------- redis ----------
async function redisMulti(cfg: { url: string; token: string }, cmds: (string | number)[][], fetchImpl: typeof fetch): Promise<any[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REDIS_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${cfg.url}/multi-exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`redis http ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data) || data.length !== cmds.length) throw new Error('redis bad response');
    return data.map((d: any) => {
      if (d && d.error) throw new Error(`redis error: ${d.error}`);
      return d?.result;
    });
  } finally {
    clearTimeout(timer);
  }
}

function evaluate(policy: Policy, counts: { win: WindowDef; count: number; ttl: number }[]): RateLimitResult {
  let denied: { win: WindowDef; retry: number } | null = null;
  let maxRetry = 0;
  let remaining = Infinity;
  let tight = counts[0];
  for (const c of counts) {
    const rem = Math.max(0, c.win.limit - c.count);
    if (rem < remaining) { remaining = rem; tight = c; }
    if (c.count > c.win.limit) {
      const retry = Math.max(1, Math.ceil(c.ttl));
      maxRetry = Math.max(maxRetry, retry);
      if (!denied || retry > denied.retry) denied = { win: c.win, retry };
    }
  }
  if (denied) {
    return { allowed: false, retryAfterSec: maxRetry, limit: denied.win.limit, remaining: 0, windowName: denied.win.name, reason: 'limit' };
  }
  return { allowed: true, retryAfterSec: 0, limit: tight.win.limit, remaining: Number.isFinite(remaining) ? remaining : 0, windowName: tight.win.name };
}

interface Opts { policy: PolicyName; identity: string; fetchImpl?: typeof fetch }

export async function checkRateLimit(opts: Opts): Promise<RateLimitResult> {
  const policy = effectivePolicy(opts.policy);
  if (disabled()) {
    const l = policy.windows[0].limit;
    return { allowed: true, retryAfterSec: 0, limit: l, remaining: l };
  }
  const idHash = hashId(opts.identity);
  const nowMs = Date.now();
  const nowSec = nowMs / 1000;
  const keyed = policy.windows.map((win) => ({
    win,
    key: `rl:${opts.policy}:${win.name}:${idHash}:${Math.floor(nowSec / win.windowSec)}`,
  }));

  const cfg = redisConfig();
  if (cfg) {
    const f = opts.fetchImpl ?? fetch;
    try {
      const counts = await Promise.all(
        keyed.map(async ({ win, key }) => {
          const r = await redisMulti(cfg, [['INCR', key], ['EXPIRE', key, win.windowSec, 'NX'], ['TTL', key]], f);
          const count = Number(r[0]);
          const ttl = Number(r[2]);
          if (!Number.isFinite(count)) throw new Error('redis bad count');
          return { win, count, ttl: Number.isFinite(ttl) && ttl > 0 ? ttl : win.windowSec };
        }),
      );
      return evaluate(policy, counts);
    } catch {
      if (failClosed() && policy.expensive) {
        return { allowed: false, retryAfterSec: 30, limit: policy.windows[0].limit, remaining: 0, reason: 'backend_unavailable' };
      }
      // fall through to memory
    }
  }
  const counts = keyed.map(({ win, key }) => {
    const { count, ttl } = memIncr(key, win.windowSec, nowMs);
    return { win, count, ttl };
  });
  return evaluate(policy, counts);
}

// ---------- concurrency ----------
export async function acquireConcurrency(opts: Opts): Promise<{ acquired: boolean; release(): Promise<void> }> {
  const policy = effectivePolicy(opts.policy);
  const max = policy.maxConcurrent;
  const noop = { acquired: true, release: async () => {} };
  if (max === undefined || disabled()) return noop;
  const key = `rl:conc:${opts.policy}:${hashId(opts.identity)}`;
  const cfg = redisConfig();

  const memAcquire = () => {
    const nowMs = Date.now();
    const { count } = memIncr(key, CONCURRENCY_TTL_SEC, nowMs, true);
    const dec = () => {
      const e = memCounters.get(key);
      if (!e) return;
      e.count = Math.max(0, e.count - 1);
      if (e.count === 0) memCounters.delete(key);
    };
    if (count > max) { dec(); return { acquired: false, release: async () => {} }; }
    let released = false;
    return { acquired: true, release: async () => { if (released) return; released = true; dec(); } };
  };

  if (!cfg) return memAcquire();
  const f = opts.fetchImpl ?? fetch;
  const decr = async () => {
    const r = await redisMulti(cfg, [['DECR', key]], f);
    if (Number(r[0]) < 0) await redisMulti(cfg, [['INCR', key]], f);
  };
  try {
    const r = await redisMulti(cfg, [['INCR', key], ['EXPIRE', key, CONCURRENCY_TTL_SEC]], f);
    const count = Number(r[0]);
    if (!Number.isFinite(count)) throw new Error('redis bad count');
    if (count > max) {
      await decr().catch(() => {});
      return { acquired: false, release: async () => {} };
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
  } catch {
    if (failClosed() && policy.expensive) return { acquired: false, release: async () => {} };
    return memAcquire();
  }
}

// ---------- client IP ----------
type Hdrs = Record<string, string | string[] | undefined>;
function firstHeader(h: Hdrs, name: string): string | undefined {
  const v = h[name] ?? h[name.toLowerCase()];
  const s = Array.isArray(v) ? v[0] : v;
  if (!s) return undefined;
  return s.split(',')[0].trim() || undefined;
}
export function getClientIp(req: { headers: Hdrs; ip?: string; socket?: { remoteAddress?: string } }): string {
  const valid = (s?: string) => (s && isIP(s) ? s : undefined);
  const headers = req.headers ?? {};
  let ip: string | undefined;
  if (process.env.VERCEL) {
    ip = valid(firstHeader(headers, 'x-vercel-forwarded-for'));
  } else if (process.env.TRUST_PROXY === 'true') {
    ip = valid(firstHeader(headers, 'x-real-ip'));
  }
  ip = ip ?? valid(req.ip) ?? valid(req.socket?.remoteAddress);
  return ip ?? 'unknown';
}

export function rateLimitHeaders(result: RateLimitResult): Record<'Retry-After' | 'RateLimit-Limit' | 'RateLimit-Remaining', string> {
  return {
    'Retry-After': String(Math.max(1, Math.ceil(result.retryAfterSec))),
    'RateLimit-Limit': String(result.limit),
    'RateLimit-Remaining': String(Math.max(0, result.remaining)),
  };
}

export function __resetRateLimitForTests(): void {
  memCounters.clear();
}
