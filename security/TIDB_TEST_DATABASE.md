# TiDB verification of the database-backed rate limiter — exact steps

**Status (honest):** the limiter, provider-quota reservation and authorization tests pass on **MariaDB 11.4.5** (local) and run in CI on **MySQL 8** (service container). They have **not been executed on TiDB**, because that needs a throw-away TiDB database that only the account owner can create. A *read-only* probe of the real cluster was done (see §1). Do §2–§3 once, before enabling the new code in production.

> [!CAUTION]
> `rateLimit.db.test.ts` **drops every table** of the database in `TEST_DATABASE_URL` and re-applies the migrations. Never point it at the production database. The test code now refuses unless **all** hold: the database name ends in `_test`, `TEST_DATABASE_CONFIRM_DROP=<that name>`, host+database differ from `DATABASE_URL`, and it is not running on Vercel / `NODE_ENV=production` (`server/security/testDatabase.ts`, covered by `testDatabase.test.ts`).

## 1. What was verified read-only against the real cluster (no writes, no DDL)

Run on 2026-11-27 with the production connection string from the local `.env` (nothing was created or changed):

| Check | Result |
|---|---|
| Strict TLS handshake (`rejectUnauthorized: true`, TLS ≥ 1.2, Node's default CA store, no custom CA) | ✅ connects |
| Server | `8.0.11-TiDB-v8.5.3-serverless` |
| `@@tidb_txn_mode` / isolation | `pessimistic` / `REPEATABLE-READ` (an autocommit single-row `UPDATE … WHERE` therefore does a *current read* — the property the atomic limiter relies on) |
| Expressions used by the limiter | `UNIX_TIMESTAMP() DIV 60`, `FLOOR(UNIX_TIMESTAMP(NOW(3))*1000)`, `CAST(DATE_FORMAT(UTC_TIMESTAMP(),'%Y%m%d') AS UNSIGNED)`, `GREATEST()` all evaluate correctly |
| `timestamp … DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP` (used by migration 0006) | the same construct already exists in production tables (`usageCounters.updatedAt` is stored as `DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`) |
| Migration state | `__drizzle_migrations` holds the 6 entries for 0000–0005; **0006 not applied** (expected). `drizzle-kit migrate` will therefore run exactly 0006, which only creates 3 new tables |
| Table sizes today | users 9, aiRequests 16, usageCounters 4 |
| **Privileges of the application user** | ⚠️ near-admin grants (`SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, SUPER, CREATE USER, FILE, …`). See §5 — use a least-privilege user for the running app. |

## 2. Create an isolated TiDB test database (free)

Best option — a **separate Starter instance** (the free tier allows up to 5 per organisation; it never shares quota or data with production):

1. <https://tidbcloud.com> → **Create Cluster** → **Starter** → name `studentgpt-test`, any region → **Create**.
2. Open the cluster → **Connect** → *Connect with*: **General** → **Generate Password**; note host, port (4000), user (looks like `xxxxxxxx.root`) and the password.
3. Open **SQL Editor** (or any MySQL client with TLS) and run:

```sql
CREATE DATABASE studentgpt_ratelimit_test;
```

(Alternative on an *existing* cluster: a separate database **and** a separate user — `CREATE DATABASE studentgpt_ratelimit_test; CREATE USER 'sgpt_test'@'%' IDENTIFIED BY '<random>'; GRANT ALL ON studentgpt_ratelimit_test.* TO 'sgpt_test'@'%';` — a separate instance is safer because RU quota and connection limits are then not shared.)

## 3. Run the integration tests against it (PowerShell)

```powershell
cd C:\Users\LENOVO\Desktop\gptt
git checkout security/hardening
$env:TEST_DATABASE_URL = "mysql://<user>:<password>@<host>:4000/studentgpt_ratelimit_test"   # URL-encode special characters in the password
$env:TEST_DATABASE_CONFIRM_DROP = "studentgpt_ratelimit_test"
Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue   # not required; removes any chance of confusion
pnpm.cmd test:db
```

`pnpm test:db` runs `rateLimit.db.test.ts` (28 real-SQL tests + 3 unit tests) and `authz.integration.test.ts` (9 tests) sequentially. TLS (`minVersion TLSv1.2`, `rejectUnauthorized: true`) is applied automatically for any non-local host. Afterwards: `Remove-Item Env:TEST_DATABASE_URL, Env:TEST_DATABASE_CONFIRM_DROP`.

### What a green run proves on TiDB

| Area | Test(s) |
|---|---|
| Migration 0006 is valid TiDB SQL; schema equals the DDL constant | "migration 0006 created the three tables…" |
| Atomic conditional `UPDATE` (single-statement compare-and-increment) | 400 concurrent requests / 4 separate pools / limit 50 → exactly 50; two-window variant |
| Transactions / retries | `poolExecutor` retries deadlock (1213) / write-conflict (9007) — exercised by the concurrency tests |
| Concurrency leases | exactly `max` winners; token-scoped release; expired-lease reclaim |
| Provider quota tracking + **pre-call reservation** | 100 concurrent reservations, cap 10 → exactly 10; token cap; settle; day rollover; fail-open on DB error |
| `INSERT IGNORE`, `ON DUPLICATE KEY UPDATE`, `DELETE … LIMIT`, `DIV`, `UNIX_TIMESTAMP` | limiter, quota and cleanup tests |
| Statement budget | "statement budget (database resource review)" |

If any test fails on TiDB, **do not enable the new code in production**.

## 4. TiDB-specific points reviewed (from the TiDB docs; *confirmed* only where §1 says so)

| Topic | Assessment |
|---|---|
| Row-level atomicity of `UPDATE … WHERE <condition on the same row>` | Pessimistic mode is the default (confirmed `pessimistic`); an autocommit DML reads the latest committed row, so two concurrent updaters serialise on the row. Needs the §3 run to be *proven*. |
| `affectedRows` | Every counted `UPDATE` changes the row, so *changed rows* and *matched rows* agree and TiDB/MySQL differences around `CLIENT_FOUND_ROWS` do not matter. `INSERT IGNORE` is only used for "create if missing"; its result is never used for a decision. |
| Multi-assignment `UPDATE … SET a=…, b=…` evaluation order | Not relied on: each expression reads only its own column, counts are assigned before starts. |
| `DELETE … LIMIT n` | Supported; chunked (2000) to stay far below the 100 MB transaction limit. |
| Idle connections | The TiDB Cloud public endpoint closes idle connections after ~340 s; the pool uses `idleTimeout 30 s`, `maxIdle 2`, keep-alive 10 s. |
| Connection cap | Starter: 400 concurrent connections per instance. Pool = 10 per serverless instance (`connectionLimit`), queue bounded at 50. ~40 simultaneously warm instances would reach the cap; Vercel Hobby rarely scales that wide. |
| Quota exhaustion | When the monthly RU quota is used up, **new connections are refused** — the limiter then fails closed for AI endpoints (503) and degrades to a strict per-instance cap for cheap endpoints; DB-backed app features are down as well. Set the spending limit to \$0 and watch RU usage (`RATE_LIMITING_DESIGN.md` §4). |

## 5. Least-privilege database user (recommended, not yet done)

The current application user can create/drop tables and users. After migration 0006 is applied with that admin user, create a restricted runtime user (run as the admin, in the SQL editor):

```sql
CREATE USER 'studentgpt_app'@'%' IDENTIFIED BY '<long random password>';
GRANT SELECT, INSERT, UPDATE, DELETE ON <database>.* TO 'studentgpt_app'@'%';
```

Put the connection string of `studentgpt_app` into the Vercel `DATABASE_URL`. Keep the admin credential only on your machine for migrations (`pnpm.cmd exec drizzle-kit migrate`). Verify with a normal login + one AI request in Preview before changing Production. `RATE_LIMIT_AUTO_MIGRATE` must stay unset/`false` in production — the runtime user cannot create tables.
