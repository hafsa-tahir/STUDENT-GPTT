import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FloodGuard, __resetFloodGuardForTests } from "./floodGuard";
import { __resetRateLimitForTests, checkRateLimit, POLICIES } from "./rateLimit";

describe("FloodGuard (per-second, per-instance pre-filter)", () => {
  it("admits exactly `perSecond` requests in one second, then rejects; resets on the next second", () => {
    const g = new FloodGuard();
    const t0 = 1_800_000_000_000;
    const results = Array.from({ length: 1000 }, () => g.hit("ip:1.2.3.4", 40, t0 + 500));
    expect(results.filter(Boolean)).toHaveLength(40); // 1000 requests in one second -> 40 pass
    expect(g.hit("ip:1.2.3.4", 40, t0 + 1000)).toBe(true); // next second
  });
  it("isolates keys (one flooding IP does not block others)", () => {
    const g = new FloodGuard();
    const t = 1_800_000_000_000;
    for (let i = 0; i < 500; i++) g.hit("ip:attacker", 40, t);
    expect(g.hit("ip:student", 40, t)).toBe(true);
  });
  it("memory stays bounded under a spoofed-identity flood", () => {
    const g = new FloodGuard();
    const t = 1_800_000_000_000;
    for (let i = 0; i < 50_000; i++) g.hit(`ip:${i}`, 40, t + (i % 3) * 1000);
    expect((g as any).slots.size).toBeLessThanOrEqual(20_000);
  });
});

describe("per-second windows in the shared (database/memory) limiter", () => {
  beforeEach(() => __resetRateLimitForTests());
  it("api and anonymous policies have a 1-second window", () => {
    expect(POLICIES.api.windows).toContainEqual({ name: "second", limit: 15, windowSec: 1 });
    expect(POLICIES.ipUnauthenticated.windows).toContainEqual({ name: "second", limit: 10, windowSec: 1 });
  });
  it("a burst of 100 anonymous requests in one second -> 10 allowed", async () => {
    const results = await Promise.all(Array.from({ length: 100 }, () => checkRateLimit({ policy: "ipUnauthenticated", identity: "ip:9.9.9.9" })));
    const allowed = results.filter(r => r.allowed).length;
    // 10/s unless the burst happened to straddle a second boundary (then at most 20)
    expect(allowed).toBeGreaterThanOrEqual(10);
    expect(allowed).toBeLessThanOrEqual(20);
    expect(results.find(r => !r.allowed)?.retryAfterSec).toBeGreaterThanOrEqual(1);
  });
});

describe("Express flood guard (app level, before auth/body parsing/database)", () => {
  const saved = process.env.FLOOD_GUARD_IP_PER_SECOND;
  beforeEach(() => { __resetFloodGuardForTests(); process.env.FLOOD_GUARD_IP_PER_SECOND = "5"; });
  afterEach(() => { if (saved === undefined) delete process.env.FLOOD_GUARD_IP_PER_SECOND; else process.env.FLOOD_GUARD_IP_PER_SECOND = saved; __resetFloodGuardForTests(); });

  it("answers 429 with Retry-After once one IP exceeds the per-second limit", async () => {
    const { createExpressApp } = await import("../app");
    const server = http.createServer(createExpressApp());
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as any).port;
    const get = () => new Promise<{ status: number; retryAfter?: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/api/auth/supabase-config", agent: false }, res => {
        res.resume(); res.on("end", () => resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] as string | undefined }));
      });
      req.on("error", reject); req.end();
    });
    try {
      const results = await Promise.all(Array.from({ length: 30 }, get));
      const rejected = results.filter(r => r.status === 429);
      expect(rejected.length).toBeGreaterThanOrEqual(15); // limit 5/s: 25 rejected (20 if the burst straddles a second)
      expect(rejected.every(r => r.retryAfter === "1")).toBe(true);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }, 20_000);
});
