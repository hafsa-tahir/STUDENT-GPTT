import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GENERIC_ERROR_MESSAGE,
  isSafeUserMessage,
  logSecurityEvent,
  redact,
  redactString,
  safeErrorMessage,
} from "./errors";
import { getAllowedOrigins, isOriginAllowed, PRODUCTION_ORIGIN } from "./http";
import { resolveDatabaseConfig } from "../db";

describe("production-safe error messages", () => {
  const prod = { production: true };

  it.each([
    "Failed query: select * from `users` where id = ? params: 5",
    "connect ECONNREFUSED 10.0.0.5:3306",
    "getaddrinfo ENOTFOUND gateway01.us-east-1.prod.aws.tidbcloud.com",
    "ENOENT: no such file or directory, open '/var/task/uploads/x.pdf'",
    "Error at Object.<anonymous> (C:\\Users\\me\\app\\server\\db.ts:12:3)",
    "Provider returned 401: Bearer sk-or-v1-abcdefghijklmnopqrstuvwxyz0123",
    "supabase service_role key invalid",
    "Cannot read properties of undefined (reading 'id')",
    "mysql2 error: Unknown column 'x'",
    "https://internal.example/path failed",
  ])("hides internal detail: %s", message => {
    expect(isSafeUserMessage(message)).toBe(false);
    expect(safeErrorMessage(new Error(message), undefined, prod)).toBe(GENERIC_ERROR_MESSAGE);
  });

  it.each(["Document not found.", "Study note not found.", "A valid study question is required.", "Only PDF documents are supported."])(
    "keeps useful validation message: %s",
    message => {
      expect(safeErrorMessage(new Error(message), undefined, prod)).toBe(message);
    }
  );

  it("hides multi-line stack traces", () => {
    expect(safeErrorMessage(new Error("Boom\n    at fn (file.js:1:1)"), undefined, prod)).toBe(GENERIC_ERROR_MESSAGE);
  });

  it("outside production returns the raw message for debugging", () => {
    expect(safeErrorMessage(new Error("raw sql detail"), undefined, { production: false })).toBe("raw sql detail");
  });
});

describe("log redaction", () => {
  it("redacts credentials, tokens and private content", () => {
    const out = redact({
      authorization: "Bearer abc.def.ghi",
      apiKey: "AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
      prompt: "my private essay",
      content: "student notes",
      email: "a@b.com",
      nested: { password: "hunter2", note: "gsk_ABCDEFGHIJKLMNOPQRSTUV" },
      url: "mysql://user:secretpass@host:3306/db",
      ok: "visible",
    }) as Record<string, any>;
    const json = JSON.stringify(out);
    for (const secret of ["abc.def.ghi", "AIzaSyABCDEF", "my private essay", "student notes", "a@b.com", "hunter2", "gsk_ABCDEF", "secretpass"]) {
      expect(json).not.toContain(secret);
    }
    expect(out.ok).toBe("visible");
  });

  it("redactString removes key-shaped values and URL credentials", () => {
    expect(redactString("key=sk-or-v1-abcdefghijklmnopqrstuvwxyz and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc12")).not.toMatch(/sk-or-v1|eyJhbGci/);
    expect(redactString("mysql://root:pw@host/db")).toBe("mysql://[REDACTED]@host/db");
  });

  it("logSecurityEvent never throws on odd input", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    process.env.SECURITY_LOG_IN_TESTS = "1";
    const circular: any = {};
    circular.self = circular;
    expect(() => logSecurityEvent("auth_failed", { circular, token: "t" })).not.toThrow();
    const line = String(spy.mock.calls[0]?.[0] ?? "");
    expect(line).not.toContain('"token":"t"');
    delete process.env.SECURITY_LOG_IN_TESTS;
    spy.mockRestore();
  });
});

describe("CORS origin allowlist", () => {
  it("production allows only the production origin plus explicit entries", () => {
    const allowed = getAllowedOrigins({ NODE_ENV: "production", ALLOWED_ORIGINS: "https://app.example.edu, *, null, javascript:alert(1)" } as any);
    expect([...allowed].sort()).toEqual(["https://app.example.edu", PRODUCTION_ORIGIN].sort());
    expect([...allowed].some(o => o.includes("localhost"))).toBe(false);
  });

  it("development origins are only added outside production", () => {
    expect(getAllowedOrigins({ NODE_ENV: "development" } as any).has("http://localhost:5173")).toBe(true);
    expect(getAllowedOrigins({ NODE_ENV: "production" } as any).has("http://localhost:5173")).toBe(false);
    expect(getAllowedOrigins({ VERCEL: "1" } as any).has("http://localhost:5173")).toBe(false);
  });

  it("never allows null, wildcard or look-alike origins", () => {
    const allowed = getAllowedOrigins({ NODE_ENV: "production" } as any);
    expect(isOriginAllowed("null", "student-gptt.vercel.app", allowed)).toBe(false);
    expect(isOriginAllowed("*", "student-gptt.vercel.app", allowed)).toBe(false);
    expect(isOriginAllowed("https://student-gptt.vercel.app.evil.com", "student-gptt.vercel.app", allowed)).toBe(false);
    expect(isOriginAllowed("http://student-gptt.vercel.app", "student-gptt.vercel.app", allowed)).toBe(false);
    expect(isOriginAllowed(PRODUCTION_ORIGIN, "student-gptt.vercel.app", allowed)).toBe(true);
  });

  it("same-host https preview deployments may call themselves, other hosts may not", () => {
    const allowed = getAllowedOrigins({ NODE_ENV: "production" } as any);
    expect(isOriginAllowed("https://preview-abc.vercel.app", "preview-abc.vercel.app", allowed)).toBe(true);
    expect(isOriginAllowed("https://evil.example", "preview-abc.vercel.app", allowed)).toBe(false);
  });
});

describe("database TLS configuration", () => {
  const url = "mysql://appuser:s3cr3tpass@gateway01.example.com:4000/studentgpt";

  it("production verifies TLS certificates and enforces TLS 1.2+", () => {
    const cfg = resolveDatabaseConfig({ NODE_ENV: "production", DATABASE_URL: url } as any);
    expect(cfg.ssl).toMatchObject({ rejectUnauthorized: true, minVersion: "TLSv1.2" });
    expect(cfg.uri).toBe(url);
  });

  it("the insecure-dev override is ignored in production (no silent downgrade)", () => {
    const cfg = resolveDatabaseConfig({ NODE_ENV: "production", DATABASE_URL: url, DB_SSL_INSECURE_DEV: "true" } as any);
    expect(cfg.ssl?.rejectUnauthorized).toBe(true);
    const vercel = resolveDatabaseConfig({ VERCEL: "1", DATABASE_URL: url, DB_SSL_INSECURE_DEV: "true" } as any);
    expect(vercel.ssl?.rejectUnauthorized).toBe(true);
  });

  it("a custom CA can be supplied", () => {
    const cfg = resolveDatabaseConfig({ NODE_ENV: "production", DATABASE_URL: url, DB_SSL_CA: "-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----" } as any);
    expect((cfg.ssl as any).ca).toContain("\n");
    expect(cfg.ssl?.rejectUnauthorized).toBe(true);
  });

  it("remote databases in development still use TLS verification by default", () => {
    expect(resolveDatabaseConfig({ NODE_ENV: "development", DATABASE_URL: url } as any).ssl?.rejectUnauthorized).toBe(true);
    expect(resolveDatabaseConfig({ NODE_ENV: "development", DATABASE_URL: url, DB_SSL_INSECURE_DEV: "true" } as any).ssl?.rejectUnauthorized).toBe(false);
  });

  it("rejects missing/invalid configuration without echoing the connection string", () => {
    for (const bad of ["", "not a url", "postgres://u:p@h/db"]) {
      let message = "";
      try {
        resolveDatabaseConfig({ NODE_ENV: "production", DATABASE_URL: bad } as any);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("s3cr3tpass");
      expect(message).not.toContain(bad || "never-empty-match");
    }
  });
});

afterEach(() => vi.restoreAllMocks());

