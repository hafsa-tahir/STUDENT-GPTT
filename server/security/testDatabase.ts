import fs from "node:fs";
import path from "node:path";

/**
 * Safety gate for every test that talks to a REAL database (rateLimit.db.test.ts, authz.integration.test.ts).
 * Those tests DROP ALL TABLES of the target database and re-apply the drizzle migrations, so a wrong URL would be
 * destructive. The gate refuses (throws, never silently skips) unless ALL of these hold:
 *   1. TEST_DATABASE_URL names a database whose name ENDS with "_test"
 *   2. TEST_DATABASE_CONFIRM_DROP equals that database name (explicit, per-database confirmation)
 *   3. host+port+database differ from DATABASE_URL (the application/production database)
 *   4. not running on Vercel / NODE_ENV=production
 * Without TEST_DATABASE_URL the DB tests are skipped (CI without a database stays green but says "skipped").
 */
export interface TestDatabase { enabled: boolean; url?: string; name?: string }

const identity = (raw: string) => {
  const u = new URL(raw);
  return `${u.hostname.toLowerCase()}:${u.port || "3306"}/${u.pathname.replace(/^\//, "")}`.toLowerCase();
};

export function resolveTestDatabase(env: NodeJS.ProcessEnv = process.env): TestDatabase {
  const url = env.TEST_DATABASE_URL?.trim();
  if (!url) return { enabled: false };
  let name: string;
  try {
    name = new URL(url).pathname.replace(/^\//, "");
  } catch {
    throw new Error("TEST_DATABASE_URL is not a valid URL (expected mysql://user:pass@host:port/<name>_test).");
  }
  if (env.VERCEL || env.NODE_ENV === "production") throw new Error("Refusing to run database tests in a production/Vercel environment.");
  if (!/^[a-z0-9_]*_test$/i.test(name)) throw new Error(`Refusing: the test database name must end with "_test" (got "${name}").`);
  if (env.TEST_DATABASE_CONFIRM_DROP !== name) {
    throw new Error(`These tests DROP ALL TABLES in "${name}". Set TEST_DATABASE_CONFIRM_DROP=${name} to confirm it is a throw-away database.`);
  }
  if (env.DATABASE_URL) {
    try {
      if (identity(env.DATABASE_URL) === identity(url)) throw new Error("Refusing: TEST_DATABASE_URL points at the same host/database as DATABASE_URL.");
    } catch (e) {
      if ((e as Error).message.startsWith("Refusing")) throw e; // unparsable DATABASE_URL: ignore
    }
  }
  return { enabled: true, url, name };
}

type Query = (sql: string) => Promise<unknown>;

/** Applies the real drizzle migrations (journal order) - proves the migration SQL on the target server. */
export async function applyDrizzleMigrations(q: Query): Promise<void> {
  const journal = JSON.parse(fs.readFileSync(path.join(process.cwd(), "drizzle/meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  for (const entry of journal.entries) {
    const sql = fs.readFileSync(path.join(process.cwd(), "drizzle", `${entry.tag}.sql`), "utf8");
    for (const statement of sql.split("--> statement-breakpoint").map(s => s.trim()).filter(Boolean)) {
      try {
        await q(statement);
      } catch (e: any) {
        if (!/already exists|Duplicate (key|column)|doesn't exist/i.test(String(e.message))) throw new Error(`migration ${entry.tag} failed: ${e.message}`);
      }
    }
  }
}

/** Drops every table of the (already gated) test database, then applies all migrations. */
export async function resetAndMigrate(q: Query, listTables: () => Promise<string[]>): Promise<void> {
  await q("SET FOREIGN_KEY_CHECKS = 0");
  for (const name of await listTables()) await q(`DROP TABLE IF EXISTS \`${name}\``);
  await applyDrizzleMigrations(q);
  await q("SET FOREIGN_KEY_CHECKS = 1");
}

/** mysql2 options for the test database: strict TLS for any non-local host (TiDB Cloud requires TLS), none for localhost/CI containers. */
export function testConnectionOptions(url: string): { uri: string; ssl?: { minVersion: "TLSv1.2"; rejectUnauthorized: true } } {
  const host = new URL(url).hostname;
  const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
  return { uri: url.split("?")[0], ...(local ? {} : { ssl: { minVersion: "TLSv1.2" as const, rejectUnauthorized: true as const } }) };
}
