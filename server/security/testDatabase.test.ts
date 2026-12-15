import { describe, expect, it } from "vitest";
import { resolveTestDatabase } from "./testDatabase";

const base = { TEST_DATABASE_URL: "mysql://u:p@tidb.example.com:4000/studentgpt_ratelimit_test", TEST_DATABASE_CONFIRM_DROP: "studentgpt_ratelimit_test" } as NodeJS.ProcessEnv;

describe("test-database safety gate (the DB tests DROP ALL TABLES)", () => {
  it("is disabled (tests skipped) without TEST_DATABASE_URL", () => {
    expect(resolveTestDatabase({} as NodeJS.ProcessEnv)).toEqual({ enabled: false });
  });
  it("enables a clearly named throw-away database with explicit confirmation", () => {
    expect(resolveTestDatabase(base)).toMatchObject({ enabled: true, name: "studentgpt_ratelimit_test" });
  });
  it("refuses names that do not END with _test (e.g. 'test' only as a prefix or substring)", () => {
    for (const name of ["studentgpt", "test_studentgpt", "contest", "studentgpt_testing", "prod"]) {
      expect(() => resolveTestDatabase({ ...base, TEST_DATABASE_URL: `mysql://u:p@h:4000/${name}`, TEST_DATABASE_CONFIRM_DROP: name })).toThrow(/_test/);
    }
  });
  it("requires the explicit confirmation to equal the database name", () => {
    expect(() => resolveTestDatabase({ ...base, TEST_DATABASE_CONFIRM_DROP: undefined })).toThrow(/TEST_DATABASE_CONFIRM_DROP/);
    expect(() => resolveTestDatabase({ ...base, TEST_DATABASE_CONFIRM_DROP: "yes" })).toThrow(/TEST_DATABASE_CONFIRM_DROP/);
  });
  it("refuses the application database even when its name looks like a test database", () => {
    expect(() => resolveTestDatabase({ ...base, DATABASE_URL: "mysql://other:secret@TIDB.example.com:4000/studentgpt_ratelimit_test" })).toThrow(/same host\/database/);
    // a different database on the same server is allowed (separate DB + user is the documented minimum)
    expect(resolveTestDatabase({ ...base, DATABASE_URL: "mysql://app:secret@tidb.example.com:4000/studentgpt" }).enabled).toBe(true);
  });
  it("refuses production/Vercel environments and malformed URLs", () => {
    expect(() => resolveTestDatabase({ ...base, VERCEL: "1" })).toThrow(/production/);
    expect(() => resolveTestDatabase({ ...base, NODE_ENV: "production" })).toThrow(/production/);
    expect(() => resolveTestDatabase({ ...base, TEST_DATABASE_URL: "not a url" })).toThrow(/valid URL/);
  });
});

