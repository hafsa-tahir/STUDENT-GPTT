import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import {
  DatabaseStore, MemoryStore, RedisStore,
  type RateLimitStore, type SlotLease, type SqlExecutor, type WindowSpec,
} from './rateLimitStores';

/**
 * Rate limiting facade. Backends (see rateLimitStores.ts, security/RATE_LIMITING_DESIGN.md):
 *   database (default in production) | redis (optional, RATE_LIMIT_BACKEND=redis) | memory (dev/tests only).
 * Production NEVER uses in-memory counters for quota. When the backend is unavailable, EXPENSIVE policies fail closed (503);
 * cheap policies drop to a strict per-instance degraded cap (a fraction of the normal limit, see degradedDecision).
 */

export type PolicyName =
  | 'api' | 'aiChat' | 'notes' | 'revision' | 'quiz' | 'flashcards' | 'research'
  | 'urlSummary' | 'externalSearch' | 'upload' | 'askDocument' | 'tts' | 'auth' | 'ipUnauthenticated'
  | 'aiTokens';

export type WindowDef = WindowSpec;
export interface Policy { windows: WindowDef[]; maxConcurrent?: number; expensive: boolean }

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  limit: number;
  /** -1 when the backend does not compute it (database backend, allowed requests). */
  remaining: number;
  windowName?: string;
  reason?: 'limit' | 'backend_unavailable';
}

const MIN = 60, HOUR = 3600, DAY = 86400;
const w = (name: string, limit: number, windowSec: number): WindowDef => ({ name, limit, windowSec });

export const POLICIES: Record<PolicyName, Policy> = {
  // Per-second windows stop bursts (e.g. 1000 req/s) across ALL instances; same database row, so no extra statements.
  // A normal page load issues ~10 parallel requests, hence 15/s per user and 10/s per anonymous IP.
  api: { windows: [w('minute', 120, MIN), w('second', 15, 1)], expensive: false },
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
  // These two protect login bootstrapping / failed-auth throttling: failing closed would lock everyone out.
  auth: { windows: [w('15min', 10, 15 * MIN)], expensive: false },
  ipUnauthenticated: { windows: [w('minute', 60, MIN), w('second', 10, 1)], expensive: false },
  // Per-user daily AI token budget (units = tokens), charged after each AI call from the provider's usage report.
  aiTokens: { windows: [w('day', 100_000, DAY)], expensive: true },
};

const CONCURRENCY_TTL_SEC = 120;

/* ---------------- configuration ---------------- */

const isProduction = (env: NodeJS.ProcessEnv = process.env) => env.NODE_ENV === 'production' || Boolean(env.VERCEL);
const disabled = () => process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_DISABLED === 'true';

function redisConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

export type Backend = 'database' | 'redis' | 'memory';

/**
 * production: database (default) or redis (explicit opt-in with credentials). "memory" is refused in production.
 * development/test: memory by default; set RATE_LIMIT_BACKEND=database to exercise the SQL store locally.
 */
export function resolveBackend(env: NodeJS.ProcessEnv = process.env): Backend {
  const requested = (env.RATE_LIMIT_BACKEND ?? '').trim().toLowerCase();
  if (requested === 'redis' && env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) return 'redis';
  if (requested === 'database') return 'database';
  if (isProduction(env)) return 'database'; // 'memory' (or anything else) is never honoured in production
  return requested === 'memory' || requested === '' ? 'memory' : 'database';
}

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

/* ---------------- store selection ---------------- */

const memoryStore = new MemoryStore();
let overrideStore: RateLimitStore | null = null;
let databaseStore: DatabaseStore | null = null;
let executorOverride: SqlExecutor | null = null;
let sharedExecutorFactory: (() => SqlExecutor) | null = null;

/** server/db wires the pooled executor in lazily (keeps this module free of a hard import cycle). */
export function __registerSharedSqlExecutor(factory: () => SqlExecutor): void {
  sharedExecutorFactory = factory;
}

function getStore(fetchImpl?: typeof fetch): RateLimitStore {
  if (overrideStore) return overrideStore;
  const backend = resolveBackend();
  if (backend === 'memory') return memoryStore;
  if (backend === 'redis') return new RedisStore(redisConfig()!, fetchImpl ?? fetch);
  if (!databaseStore) {
    const exec = executorOverride ?? sharedExecutorFactory?.();
    if (!exec) throw new Error('database rate-limit executor is not configured');
    const autoCreate = process.env.RATE_LIMIT_AUTO_MIGRATE === 'true' || (!isProduction() && process.env.RATE_LIMIT_AUTO_MIGRATE !== 'false');
    databaseStore = new DatabaseStore(exec, { autoCreate });
  }
  return databaseStore;
}

let lastBackendLog = 0;
function logBackendFailure(error: unknown): void {
  const now = Date.now();
  if (now - lastBackendLog < 30_000) return;
  lastBackendLog = now;
  const code = (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown');
  const hint = code === 'ER_NO_SUCH_TABLE' ? ' (apply drizzle migration 0006 before deploying)' : '';
  console.error(JSON.stringify({ level: 'security', event: 'rate_limit_backend_error', backend: resolveBackend(), code, message: String((error as Error)?.message ?? error).slice(0, 160) + hint }));
}

/* ---------------- public API ---------------- */

interface Opts { policy: PolicyName; identity: string; fetchImpl?: typeof fetch }

const unavailable = (policy: Policy): RateLimitResult => ({
  allowed: false, retryAfterSec: 30, limit: policy.windows[0].limit, remaining: 0, reason: 'backend_unavailable',
});

/**
 * DEGRADED MODE (cheap policies only, and only while the shared backend errors). Failing fully open would let an
 * attacker who can make the limiter database fail (or who simply waits for an outage) hammer login and the API without
 * limit; failing fully closed would lock every student out of login. Compromise: a per-instance emergency counter with
 * a FRACTION of the normal limit. It can only ever make the policy stricter than normal - never looser - and it is not
 * used in normal operation, so it does not weaken "production never uses in-memory counters" for quota enforcement.
 */
const DEGRADED_FRACTION: Partial<Record<PolicyName, number>> = { api: 0.25, ipUnauthenticated: 0.25, auth: 0.5 };
const degradedStore = new MemoryStore();

async function degradedDecision(name: PolicyName, policy: Policy, identity: string): Promise<RateLimitResult> {
  const fraction = DEGRADED_FRACTION[name] ?? 0.25;
  const windows = policy.windows.map(win => ({ ...win, limit: Math.max(1, Math.floor(win.limit * fraction)) }));
  const outcome = await degradedStore.consume({ policy: `degraded:${name}`, identityHash: hashId(identity), windows, cost: 1 });
  return { ...outcome, reason: outcome.allowed ? undefined : 'limit' };
}

/**
 * Atomically checks (and consumes) quota for every window of the policy; all-or-nothing, denied requests never consume.
 * `cost` = units to consume (default 1). `cost: 0` only checks.
 */
export async function checkRateLimit(opts: Opts & { cost?: number }): Promise<RateLimitResult> {
  const policy = effectivePolicy(opts.policy);
  if (disabled()) {
    const l = policy.windows[0].limit;
    return { allowed: true, retryAfterSec: 0, limit: l, remaining: l };
  }
  try {
    const store = getStore(opts.fetchImpl);
    const outcome = await store.consume({ policy: opts.policy, identityHash: hashId(opts.identity), windows: policy.windows, cost: opts.cost ?? 1 });
    return { ...outcome, reason: outcome.allowed ? undefined : 'limit' };
  } catch (error) {
    logBackendFailure(error);
    if (policy.expensive) return unavailable(policy); // fail CLOSED for expensive endpoints
    return degradedDecision(opts.policy, policy, opts.identity); // cheap policies: strict emergency cap, never unlimited
  }
}

/** Charges usage (e.g. AI tokens) after the fact. Never throws; accounting failures must not break a response. */
export async function chargeUsage(opts: { policy: PolicyName; identity: string; amount: number; fetchImpl?: typeof fetch }): Promise<void> {
  if (disabled() || !(opts.amount > 0)) return;
  const policy = effectivePolicy(opts.policy);
  try {
    await getStore(opts.fetchImpl).add({ policy: opts.policy, identityHash: hashId(opts.identity), windows: policy.windows, amount: opts.amount });
  } catch (error) {
    logBackendFailure(error);
  }
}

const NO_LEASE: SlotLease = { acquired: false, release: async () => undefined };

/** Per-identity in-flight limiter. Expensive policies fail closed when the backend is unavailable. */
export async function acquireConcurrency(opts: Opts): Promise<{ acquired: boolean; release(): Promise<void> }> {
  const policy = effectivePolicy(opts.policy);
  const max = policy.maxConcurrent;
  if (max === undefined || disabled()) return { acquired: true, release: async () => undefined };
  try {
    return await getStore(opts.fetchImpl).acquireSlot({ policy: opts.policy, identityHash: hashId(opts.identity), max, ttlSec: CONCURRENCY_TTL_SEC });
  } catch (error) {
    logBackendFailure(error);
    if (policy.expensive) return NO_LEASE;
    return { acquired: true, release: async () => undefined };
  }
}

/** The database-backed store currently in use (for maintenance/cleanup); null for other backends. */
export function getDatabaseStore(): DatabaseStore | null {
  try {
    const store = getStore();
    return store instanceof DatabaseStore ? store : null;
  } catch {
    return null;
  }
}

/* ---------------- client IP ---------------- */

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

/* ---------------- test hooks ---------------- */

export function __resetRateLimitForTests(): void {
  memoryStore.reset();
  degradedStore.reset();
  overrideStore = null;
  databaseStore = null;
  executorOverride = null;
  lastBackendLog = 0;
}
export function __setRateLimitStoreForTests(store: RateLimitStore | null): void {
  overrideStore = store;
}
export function __setRateLimitExecutorForTests(exec: SqlExecutor | null): void {
  executorOverride = exec;
  databaseStore = null;
}
