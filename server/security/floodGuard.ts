/**
 * Flood guard: a tiny per-instance, per-second counter that runs BEFORE anything expensive (body parsing, token
 * verification, database). It exists to absorb request floods (e.g. 1000 requests/second from one IP or one account)
 * without spending database writes, Supabase calls or AI quota on them.
 *
 * It is deliberately an ADDITIONAL, stricter-or-equal layer, never a replacement: the real per-user/per-IP limits
 * (including the per-second window) are enforced atomically in the database across all serverless instances
 * (rateLimit.ts). Because this counter is per instance, N warm instances can each admit up to the limit - that is
 * acceptable because the database layer still applies one shared limit behind it, and the edge firewall (Vercel WAF)
 * sits in front of both.
 */

const MAX_KEYS = 20_000;

interface Slot { second: number; count: number }

export class FloodGuard {
  private slots = new Map<string, Slot>();

  /** Counts one request for `key` and returns false when it exceeds `perSecond` in the current second. */
  hit(key: string, perSecond: number, nowMs = Date.now()): boolean {
    const second = Math.floor(nowMs / 1000);
    const slot = this.slots.get(key);
    if (!slot || slot.second !== second) {
      if (this.slots.size >= MAX_KEYS) this.prune(second);
      this.slots.set(key, { second, count: 1 });
      return 1 <= perSecond;
    }
    slot.count++;
    return slot.count <= perSecond;
  }

  private prune(second: number): void {
    for (const [key, slot] of this.slots) if (slot.second !== second) this.slots.delete(key);
    // still full (one-second burst from > MAX_KEYS identities): drop the oldest insertions
    while (this.slots.size >= MAX_KEYS) {
      const first = this.slots.keys().next().value;
      if (first === undefined) break;
      this.slots.delete(first);
    }
  }

  reset(): void {
    this.slots.clear();
  }
}

const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
};

/** Per IP, all /api traffic, checked before auth and body parsing. A normal page load issues about 10 requests. */
export const floodLimitPerIp = () => envInt("FLOOD_GUARD_IP_PER_SECOND", 40);
/** Per signed-in user, checked before the database limiter. Mirrors the database `api` per-second window. */
export const floodLimitPerUser = () => envInt("RATE_LIMIT_API_SECOND", 15);

export const floodGuard = new FloodGuard();

export function __resetFloodGuardForTests(): void {
  floodGuard.reset();
}

