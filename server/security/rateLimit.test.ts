import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  checkRateLimit, acquireConcurrency, getClientIp, rateLimitHeaders, __resetRateLimitForTests, __setRateLimitStoreForTests,
} from './rateLimit';
import { MemoryStore } from './rateLimitStores';

function fakeUpstash() {
  const store = new Map<string, { v: number; exp: number | null }>();
  const keys: string[] = [];
  const state = { down: false, calls: 0 };
  const live = (k: string) => {
    const e = store.get(k);
    if (e && e.exp !== null && e.exp <= Date.now()) { store.delete(k); return undefined; }
    return e;
  };
  const exec = (cmd: (string | number)[]) => {
    const [op, key, a, b] = cmd as [string, string, any, any];
    keys.push(key);
    const e = live(key);
    switch (op) {
      case 'INCR': { const n = (e?.v ?? 0) + 1; store.set(key, { v: n, exp: e?.exp ?? null }); return n; }
      case 'INCRBY': { const n = (e?.v ?? 0) + Number(a); store.set(key, { v: n, exp: e?.exp ?? null }); return n; }
      case 'GET': return e ? String(e.v) : null;
      case 'DECR': { const n = (e?.v ?? 0) - 1; store.set(key, { v: n, exp: e?.exp ?? null }); return n; }
      case 'EXPIRE': {
        const cur = live(key); if (!cur) return 0;
        if (b === 'NX' && cur.exp !== null) return 0;
        cur.exp = Date.now() + Number(a) * 1000; return 1;
      }
      case 'TTL': { const cur = live(key); if (!cur) return -2; return cur.exp === null ? -1 : Math.ceil((cur.exp - Date.now()) / 1000); }
      default: throw new Error('unsupported ' + op);
    }
  };
  const fetchImpl = (async (url: any, init: any) => {
    state.calls++;
    if (state.down) throw new Error('network down');
    expect(String(url)).toBe('https://redis.test/multi-exec');
    expect(init.headers.Authorization).toBe('Bearer tok');
    const cmds = JSON.parse(init.body);
    const out = cmds.map((c: any) => ({ result: exec(c) }));
    return new Response(JSON.stringify(out), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, keys, state, store };
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ENV_KEYS = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'RATE_LIMIT_FAIL_CLOSED', 'RATE_LIMIT_DISABLED',
  'VERCEL', 'TRUST_PROXY', 'RATE_LIMIT_BACKEND', 'RATE_LIMIT_AUTO_MIGRATE', 'RATE_LIMIT_AICHAT_MINUTE', 'RATE_LIMIT_AICHAT_DAY', 'RATE_LIMIT_NOTES_HOUR'];
let saved: Record<string, string | undefined>;
const useRedis = () => { process.env.RATE_LIMIT_BACKEND = 'redis'; process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test'; process.env.UPSTASH_REDIS_REST_TOKEN = 'tok'; };

beforeEach(() => {
  saved = { NODE_ENV: process.env.NODE_ENV };
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  __resetRateLimitForTests();
});
afterEach(() => {
  vi.useRealTimers();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('checkRateLimit (redis)', () => {
  it('isolates identities', async () => {
    useRedis(); const r = fakeUpstash();
    for (let i = 0; i < 5; i++) await checkRateLimit({ policy: 'tts', identity: 'A', fetchImpl: r.fetchImpl });
    for (let i = 0; i < 20; i++) await checkRateLimit({ policy: 'tts', identity: 'A', fetchImpl: r.fetchImpl });
    expect((await checkRateLimit({ policy: 'tts', identity: 'A', fetchImpl: r.fetchImpl })).allowed).toBe(false);
    expect((await checkRateLimit({ policy: 'tts', identity: 'B', fetchImpl: r.fetchImpl })).allowed).toBe(true);
  });

  it('enforces burst window and longer window', async () => {
    useRedis(); const r = fakeUpstash(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const c = () => checkRateLimit({ policy: 'notes', identity: 'u', fetchImpl: r.fetchImpl });
    for (let i = 0; i < 3; i++) expect((await c()).allowed).toBe(true);
    const d = await c();
    expect(d.allowed).toBe(false); expect(d.windowName).toBe('burst'); expect(d.reason).toBe('limit');
    expect(d.retryAfterSec).toBeGreaterThanOrEqual(1); expect(d.retryAfterSec).toBeLessThanOrEqual(60);
    // hourly cap: 10/hour; advance a minute at a time using fresh burst windows
    let allowed = 3;
    for (let m = 1; m < 10; m++) {
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, m)));
      for (let i = 0; i < 3; i++) if ((await c()).allowed) allowed++;
    }
    // the burst-denied probe above also counted against the hourly window (atomic INCR on all windows)
    expect(allowed).toBe(9);
    const last = await c();
    expect(last.allowed).toBe(false); expect(last.windowName).toBe('hour');
    expect(last.retryAfterSec).toBeGreaterThan(60);
  });

  it('resets after window passes', async () => {
    useRedis(); const r = fakeUpstash(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const c = () => checkRateLimit({ policy: 'tts', identity: 'u', fetchImpl: r.fetchImpl });
    for (let i = 0; i < 20; i++) await c();
    expect((await c()).allowed).toBe(false);
    vi.advanceTimersByTime(61_000);
    expect((await c()).allowed).toBe(true);
  });

  it('is atomic under 50 concurrent checks', async () => {
    useRedis(); const r = fakeUpstash();
    const res = await Promise.all(Array.from({ length: 50 }, () => checkRateLimit({ policy: 'tts', identity: 'u', fetchImpl: r.fetchImpl })));
    expect(res.filter((x) => x.allowed).length).toBe(20);
  });

  it('never sends raw identity to redis', async () => {
    useRedis(); const r = fakeUpstash();
    await checkRateLimit({ policy: 'auth', identity: 'victim@example.com|1.2.3.4', fetchImpl: r.fetchImpl });
    expect(r.keys.length).toBeGreaterThan(0);
    for (const k of r.keys) {
      expect(k).not.toContain('victim'); expect(k).not.toContain('1.2.3.4');
      expect(k).toContain(sha('victim@example.com|1.2.3.4'));
      expect(k.startsWith('rl:auth:15min:')).toBe(true);
    }
  });

  it('env overrides change limits', async () => {
    useRedis(); const r = fakeUpstash();
    process.env.RATE_LIMIT_AICHAT_MINUTE = '2';
    const c = () => checkRateLimit({ policy: 'aiChat', identity: 'u', fetchImpl: r.fetchImpl });
    expect((await c()).allowed).toBe(true); expect((await c()).allowed).toBe(true);
    const d = await c(); expect(d.allowed).toBe(false); expect(d.limit).toBe(2);
  });
});

describe('backend failures (no in-memory fallback)', () => {
  it('Redis down: EXPENSIVE policies fail closed; cheap policies drop to a strict degraded cap (never unlimited)', async () => {
    useRedis(); const r = fakeUpstash(); r.state.down = true;
    for (let i = 0; i < 15; i++) {
      expect(await checkRateLimit({ policy: 'aiChat', identity: 'u', fetchImpl: r.fetchImpl })).toMatchObject({ allowed: false, reason: 'backend_unavailable', retryAfterSec: 30 });
    }
    let api = 0, ip = 0, auth = 0;
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-01-01T00:00:00.250Z')); // one fixed second
    for (let i = 0; i < 300; i++) {
      if ((await checkRateLimit({ policy: 'api', identity: 'u', fetchImpl: r.fetchImpl })).allowed) api++;
      if ((await checkRateLimit({ policy: 'ipUnauthenticated', identity: 'ip:1.2.3.4', fetchImpl: r.fetchImpl })).allowed) ip++;
      if ((await checkRateLimit({ policy: 'auth', identity: 'ip:1.2.3.4', fetchImpl: r.fetchImpl })).allowed) auth++;
    }
    vi.useRealTimers();
    // exactly a fraction of the normal limits; within one second the per-second windows bind first:
    // api 15/s -> 3, ipUnauthenticated 10/s -> 2, auth 10/15min -> 5
    expect(api).toBe(3); expect(ip).toBe(2); expect(auth).toBe(5);
    // a different identity still gets service (degraded mode is per identity, not a global lockout)
    expect((await checkRateLimit({ policy: 'api', identity: 'someone-else', fetchImpl: r.fetchImpl })).allowed).toBe(true);
  });

  it('Redis non-200 also fails closed for expensive policies', async () => {
    useRedis();
    const bad = (async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    let n = 0;
    for (let i = 0; i < 25; i++) if ((await checkRateLimit({ policy: 'tts', identity: 'u', fetchImpl: bad })).allowed) n++;
    expect(n).toBe(0);
  });

  it('production without a configured database executor fails closed (memory is never used)', async () => {
    (process.env as any).NODE_ENV = 'production';
    for (let i = 0; i < 5; i++) expect((await checkRateLimit({ policy: 'tts', identity: 'u' }))).toMatchObject({ allowed: false, reason: 'backend_unavailable' });
    expect((await acquireConcurrency({ policy: 'aiChat', identity: 'u' })).acquired).toBe(false);
  });

  it('development default is the in-memory store without calling fetch', async () => {
    const f = vi.fn();
    let n = 0;
    for (let i = 0; i < 25; i++) if ((await checkRateLimit({ policy: 'tts', identity: 'u', fetchImpl: f as any })).allowed) n++;
    expect(n).toBe(20); expect(f).not.toHaveBeenCalled();
  });

  it('memory window resets with time and denied requests do not consume quota', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    for (let i = 0; i < 40; i++) await checkRateLimit({ policy: 'tts', identity: 'u' });
    expect((await checkRateLimit({ policy: 'tts', identity: 'u' })).allowed).toBe(false);
    vi.advanceTimersByTime(61_000);
    expect((await checkRateLimit({ policy: 'tts', identity: 'u' })).allowed).toBe(true);
  });

  it('memory store is all-or-nothing across windows (burst denial does not consume the hourly quota)', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const c = () => checkRateLimit({ policy: 'notes', identity: 'u' });
    for (let i = 0; i < 3; i++) expect((await c()).allowed).toBe(true);
    for (let i = 0; i < 5; i++) expect((await c()).windowName).toBe('burst'); // denied, not counted
    let allowed = 3;
    for (let m = 1; m < 10; m++) { vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, m))); for (let i = 0; i < 3; i++) if ((await c()).allowed) allowed++; }
    expect(allowed).toBe(10); // exactly the hourly limit
    expect((await c()).windowName).toBe('hour');
  });
});

describe('RATE_LIMIT_DISABLED', () => {
  it('honored in test env', async () => {
    process.env.NODE_ENV = 'test'; process.env.RATE_LIMIT_DISABLED = 'true';
    for (let i = 0; i < 50; i++) expect((await checkRateLimit({ policy: 'tts', identity: 'u' })).allowed).toBe(true);
  });
  it('ignored in production (limits still apply)', async () => {
    (process.env as any).NODE_ENV = 'production'; process.env.RATE_LIMIT_DISABLED = 'true';
    __setRateLimitStoreForTests(new MemoryStore()); // stands in for the database in this unit test
    let n = 0;
    for (let i = 0; i < 50; i++) if ((await checkRateLimit({ policy: 'tts', identity: 'u' })).allowed) n++;
    expect(n).toBe(20);
  });
});

describe('acquireConcurrency', () => {
  for (const mode of ['redis', 'memory'] as const) {
    describe(mode, () => {
      const setup = () => {
        const r = fakeUpstash();
        if (mode === 'redis') useRedis();
        return { r, args: { policy: 'aiChat' as const, identity: 'u', fetchImpl: r.fetchImpl } };
      };
      it('acquires up to max then rejects; release frees; double release safe; failed acquire no leak', async () => {
        const { args } = setup();
        const a = await acquireConcurrency(args), b = await acquireConcurrency(args);
        expect([a.acquired, b.acquired]).toEqual([true, true]);
        const c = await acquireConcurrency(args);
        expect(c.acquired).toBe(false);
        await c.release(); await c.release(); // failed release is a no-op
        expect((await acquireConcurrency(args)).acquired).toBe(false);
        await a.release(); await a.release(); // double release frees one slot only
        const d = await acquireConcurrency(args);
        expect(d.acquired).toBe(true);
        expect((await acquireConcurrency(args)).acquired).toBe(false);
        await b.release(); await d.release();
        expect((await acquireConcurrency(args)).acquired).toBe(true);
      });
      it('policies without maxConcurrent always acquire', async () => {
        const { r } = setup();
        for (let i = 0; i < 5; i++) expect((await acquireConcurrency({ policy: 'tts', identity: 'u', fetchImpl: r.fetchImpl })).acquired).toBe(true);
      });
    });
  }

  it('redis keys do not contain raw identity and counter never negative', async () => {
    useRedis(); const r = fakeUpstash();
    const a = await acquireConcurrency({ policy: 'quiz', identity: 'raw-user-id', fetchImpl: r.fetchImpl });
    await a.release(); await a.release();
    for (const k of r.keys) expect(k).not.toContain('raw-user-id');
    const vals = [...r.store.values()].map((e) => e.v);
    expect(vals.every((v) => v >= 0)).toBe(true);
  });

  it('redis down: expensive concurrency fails closed (no in-process slots)', async () => {
    useRedis(); const r = fakeUpstash(); r.state.down = true;
    const args = { policy: 'aiChat' as const, identity: 'u', fetchImpl: r.fetchImpl };
    expect((await acquireConcurrency(args)).acquired).toBe(false);
    expect((await acquireConcurrency({ ...args, identity: 'other' })).acquired).toBe(false);
  });
});

describe('getClientIp', () => {
  it('ignores forged X-Forwarded-For', () => {
    expect(getClientIp({ headers: { 'x-forwarded-for': '6.6.6.6' }, socket: { remoteAddress: '9.9.9.9' } })).toBe('9.9.9.9');
    expect(getClientIp({ headers: { 'x-forwarded-for': '6.6.6.6' }, ip: '8.8.8.8' })).toBe('8.8.8.8');
  });
  it('honors x-vercel-forwarded-for only when VERCEL set', () => {
    const req = { headers: { 'x-vercel-forwarded-for': '1.2.3.4, 5.6.7.8', 'x-forwarded-for': '6.6.6.6' }, ip: '9.9.9.9' };
    expect(getClientIp(req)).toBe('9.9.9.9');
    process.env.VERCEL = '1';
    expect(getClientIp(req)).toBe('1.2.3.4');
    expect(getClientIp({ headers: { 'x-real-ip': '2.2.2.2' }, ip: '9.9.9.9' })).toBe('9.9.9.9');
  });
  it('x-real-ip only with TRUST_PROXY=true', () => {
    const req = { headers: { 'x-real-ip': '2.2.2.2' }, ip: '9.9.9.9' };
    expect(getClientIp(req)).toBe('9.9.9.9');
    process.env.TRUST_PROXY = 'true';
    expect(getClientIp(req)).toBe('2.2.2.2');
  });
  it('invalid -> unknown; ipv6 ok', () => {
    process.env.VERCEL = '1';
    expect(getClientIp({ headers: { 'x-vercel-forwarded-for': 'not-an-ip' } })).toBe('unknown');
    expect(getClientIp({ headers: {}, ip: 'garbage' })).toBe('unknown');
    expect(getClientIp({ headers: { 'x-vercel-forwarded-for': ['2001:db8::1'] } })).toBe('2001:db8::1');
  });
});

describe('rateLimitHeaders', () => {
  it('formats strings', () => {
    expect(rateLimitHeaders({ allowed: false, retryAfterSec: 12, limit: 10, remaining: 0 })).toEqual({
      'Retry-After': '12', 'RateLimit-Limit': '10', 'RateLimit-Remaining': '0',
    });
    expect(rateLimitHeaders({ allowed: false, retryAfterSec: 0, limit: 3, remaining: -1 })['Retry-After']).toBe('1');
  });
});
