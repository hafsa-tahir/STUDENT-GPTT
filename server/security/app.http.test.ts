import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createExpressApp } from "../app";
import { __resetRateLimitForTests } from "./rateLimit";
import { PRODUCTION_ORIGIN } from "./http";

/**
 * HTTP-level security regression tests against the real Express app (no database, no live providers).
 * Supabase is deliberately unconfigured so authentication fails closed.
 */

let server: http.Server;
let port = 0;
const savedEnv: Record<string, string | undefined> = {};

function request(
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: string | Buffer } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers: options.headers },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

beforeAll(async () => {
  for (const key of ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"]) {
    savedEnv[key] = process.env[key];
    process.env[key] = "";
  }
  __resetRateLimitForTests();
  server = http.createServer(createExpressApp());
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("security headers", () => {
  it("sets hardening headers and hides the framework", async () => {
    const res = await request("GET", "/api/health");
    expect(res.status).toBe(200);
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(res.headers["permissions-policy"]).toContain("camera=()");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("CORS policy", () => {
  it("allows the production origin with credentials and Vary: Origin", async () => {
    const res = await request("GET", "/api/health", { headers: { Origin: PRODUCTION_ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(PRODUCTION_ORIGIN);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(String(res.headers["vary"])).toContain("Origin");
  });

  it("rejects unapproved origins and never reflects them", async () => {
    const res = await request("GET", "/api/health", { headers: { Origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("rejects the null origin", async () => {
    const res = await request("GET", "/api/health", { headers: { Origin: "null" } });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers preflight only for approved origins", async () => {
    const ok = await request("OPTIONS", "/api/trpc/x", {
      headers: { Origin: PRODUCTION_ORIGIN, "Access-Control-Request-Method": "POST" },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers["access-control-allow-methods"]).toContain("POST");
    expect(ok.headers["access-control-allow-methods"]).not.toContain("DELETE");
    const bad = await request("OPTIONS", "/api/trpc/x", {
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
    });
    expect(bad.status).toBe(403);
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("authentication fails closed", () => {
  it.each([
    ["POST", "/api/tts"],
    ["POST", "/api/chat/stream"],
    ["POST", "/api/documents/upload"],
    ["GET", "/api/documents/1/download"],
    ["GET", "/api/research-exports/1/download"],
    ["GET", "/manus-storage/private/student-documents/1/file.pdf"],
  ])("%s %s requires authentication", async (method, path) => {
    const res = await request(method, path, { headers: { "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined });
    expect(res.status).toBe(401);
  });

  it("GET /api/tts is not available (text must not travel in URLs)", async () => {
    const res = await request("GET", "/api/tts?text=secret%20narration");
    expect(res.status).toBe(405);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("storage proxy never serves files for traversal attempts", async () => {
    const res = await request("GET", "/manus-storage/..%2f..%2f.env");
    expect(res.status).toBe(401);
    expect(res.text).not.toMatch(/DATABASE_URL|SERVICE_ROLE|API_KEY/);
  });

  it("tRPC protected procedures reject missing and garbage tokens with a generic message", async () => {
    for (const headers of [{}, { Authorization: "Bearer garbage" }, { Authorization: "Bearer aaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbb.cccccccc" }]) {
      const res = await request("GET", "/api/trpc/academic.listSubjects", { headers });
      expect(res.status).toBe(401);
      expect(res.text).not.toMatch(/Auth Error|supabase|invalid jwt|expired|signature/i);
    }
  });
});

describe("error handling and body limits", () => {
  it("does not reflect request paths in 404 responses", async () => {
    const res = await request("GET", "/api/<script>alert(1)</script>-nope");
    expect(res.status).toBe(404);
    expect(res.text).not.toContain("script");
    expect(res.text).not.toMatch(/Route not found: /);
  });

  it("rejects oversized JSON bodies on ordinary endpoints (1 MB cap) without leaking internals", async () => {
    const big = JSON.stringify({ data: "x".repeat(2 * 1024 * 1024) });
    const res = await request("POST", "/api/trpc/chat.send", { headers: { "Content-Type": "application/json" }, body: big });
    expect(res.status).toBe(413);
    expect(res.text).not.toMatch(/stack|PayloadTooLarge|node_modules|at \w+/);
  });

  it("returns a controlled error for malformed JSON", async () => {
    const res = await request("POST", "/api/trpc/chat.send", { headers: { "Content-Type": "application/json" }, body: "{not json" });
    expect([400, 401]).toContain(res.status);
    expect(res.text).not.toMatch(/SyntaxError|node_modules|at \w+/);
  });
});

describe("maintenance cleanup route", () => {
  const saved = process.env.CRON_SECRET;
  afterAll(() => { if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved; });

  it("is disabled (404) unless CRON_SECRET is configured", async () => {
    delete process.env.CRON_SECRET;
    expect((await request("GET", "/api/maintenance/cleanup")).status).toBe(404);
    process.env.CRON_SECRET = "short";
    expect((await request("GET", "/api/maintenance/cleanup", { headers: { Authorization: "Bearer short" } })).status).toBe(404);
  });

  it("requires the exact bearer secret when enabled", async () => {
    process.env.CRON_SECRET = "a-long-random-cron-secret-123";
    expect((await request("GET", "/api/maintenance/cleanup")).status).toBe(401);
    expect((await request("GET", "/api/maintenance/cleanup", { headers: { Authorization: "Bearer wrong-secret" } })).status).toBe(401);
    expect((await request("GET", "/api/maintenance/cleanup", { headers: { Authorization: "Bearer a-long-random-cron-secret-124" } })).status).toBe(401);
    expect((await request("GET", "/api/maintenance/cleanup", { headers: { Authorization: "Bearer a-long-random-cron-secret-123", Origin: "https://evil.example" } })).status).toBe(403);
  });
});

describe("rate limiting (last: it exhausts the anonymous per-IP bucket)", () => {
  it("returns HTTP 429 with Retry-After for repeated anonymous requests", async () => {
    __resetRateLimitForTests();
    let limited: Awaited<ReturnType<typeof request>> | undefined;
    for (let i = 0; i < 80 && !limited; i++) {
      const res = await request("GET", "/api/auth/supabase-config");
      if (res.status === 429) limited = res;
    }
    expect(limited).toBeDefined();
    expect(Number(limited!.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(limited!.text).toMatch(/Too many requests/i);
  });
});

