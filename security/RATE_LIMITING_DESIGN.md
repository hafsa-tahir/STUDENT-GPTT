# StudentGPT — Database-backed Rate Limiting (design, evidence, limits)

**Verdict: viable — implemented and tested. Redis is not required.** Zero-budget deployment keeps using the existing MySQL/TiDB database. Redis (Upstash) stays available as an *optional* alternative backend.

> The existing `usageCounters` and `aiRequests` tables are **not sufficient on their own** (reasons below), so migration `0006` adds three small tables. Everything else reuses the database, the connection pool and the Drizzle migration workflow you already have.

## 1. Can the existing tables do it?

| Table | What it is | Why it cannot be the limiter | What it is still good for |
|---|---|---|---|
| `usageCounters` | one row per `(userId, periodKey='YYYY-MM')`: `chatRequests`, `generatedTokens`, `uploadBytes` | • one **monthly** window only (no per-minute / per-hour / per-day) • `userId` is a NOT NULL FK → no IP-based identities, no anonymous traffic • fixed columns for chat only • no expiry column • was updated read-modify-write (racy) | Monthly accounting. Now incremented atomically (`SET chatRequests = chatRequests + 1`, `generatedTokens = generatedTokens + n`); rows older than 13 months are cleaned up. |
| `aiRequests` | append-only audit log, one row per AI request (`feature` enum: chat, quiz, flashcards, embedding, document_qa) | • counting a time window means `SELECT COUNT(*) … WHERE createdAt > now-60s` **then** `INSERT` — a check-then-act race: N concurrent requests all see the same count and all pass • enum cannot name notes/revision/research/URL/upload/TTS • FK to `users` • counting scans an ever-growing table | Audit/analytics. Rows older than 90 days are cleaned up. |

An atomic limiter needs a **single-row compare-and-increment**. That is what `rateLimitCounters` provides.

## 2. Design

### Tables (migration `drizzle/0006_dazzling_tenebrous.sql`, schema in `drizzle/schema.ts`)

| Table | Key | Purpose |
|---|---|---|
| `rateLimitCounters` | `bucketKey = sha256(policy:sha256(identity))` | up to **3 windows per row** (`wNStart` window index, `wNCount`), `expiresAt` for cleanup. No raw user id / IP / e-mail is ever stored. |
| `rateLimitSlots` | `(bucketKey, slot)` | concurrency leases: `token`, `expiresAtMs` (a slot is free when its lease expired). |
| `aiProviderQuota` | `(providerKey, dayKey)` | per provider/model per UTC day: `requests`, `promptTokens`, `completionTokens`, `rateLimited`, `cooldownUntil`. |

### The atomic step (one SQL statement, all windows, all-or-nothing)

```sql
UPDATE rateLimitCounters SET
  w0Count = IF(w0Start = (UNIX_TIMESTAMP() DIV 60),    w0Count, 0) + 1,
  w1Count = IF(w1Start = (UNIX_TIMESTAMP() DIV 86400), w1Count, 0) + 1,
  w0Start = (UNIX_TIMESTAMP() DIV 60), w1Start = (UNIX_TIMESTAMP() DIV 86400),
  expiresAt = UNIX_TIMESTAMP() + 86520
WHERE bucketKey = ?
  AND IF(w0Start = (UNIX_TIMESTAMP() DIV 60),    w0Count, 0) < 10     -- per-minute limit
  AND IF(w1Start = (UNIX_TIMESTAMP() DIV 86400), w1Count, 0) < 100;   -- per-day limit
-- affectedRows = 1  → admitted AND counted;  0 → denied (or row missing → INSERT IGNORE + retry)
```

* **Atomic:** InnoDB/TiDB take the row lock and re-evaluate `WHERE` against the latest committed row, so two concurrent requests can never both take the last slot.
* **All-or-nothing:** a request refused by the minute window does **not** consume the daily quota (and vice-versa) — they are in one conditional statement. (The Redis backend counts every attempt; the database backend is stricter-correct.)
* **Database clock:** `UNIX_TIMESTAMP()` is evaluated by the database, so Vercel instance clock skew is irrelevant and every instance agrees on window boundaries.
* **Lazy reset / no cron needed for correctness:** a stale `wNStart` means "count = 0". Rows are only *garbage* after `expiresAt` and are deleted by cleanup.
* **Happy path = 1 round trip.** The first request for a bucket costs 3 (UPDATE → SELECT → INSERT IGNORE → UPDATE). Denials add one `SELECT` to compute `Retry-After`.
* Assignments are ordered counts-first-then-starts and each expression only reads its own columns, so the result is identical whether the engine evaluates `SET` left-to-right (MySQL/MariaDB) or against the old row (standard SQL).

### Concurrency (in-flight) protection
Each slot is a row; acquiring is `UPDATE … SET token = ?, expiresAtMs = now+ttl WHERE bucketKey = ? AND slot = ? AND expiresAtMs < now` (affectedRows = 1 ⇒ got it). Release is `UPDATE … SET token = NULL, expiresAtMs = 0 WHERE bucketKey = ? AND token = ?` — **token-scoped and idempotent**, so a stale or duplicate release can never free someone else's slot. A crashed function frees its slot automatically when the 120 s lease expires.

### Per-user daily token budget (AI provider quota → user quota)
`aiTokens` policy (default 100 000 tokens/day/user, `RATE_LIMIT_AITOKENS_DAY`). Before any AI procedure runs the gate does a cheap read-only check; after each successful provider call `llm.ts` charges the reported `total_tokens` to the caller (identity carried via `AsyncLocalStorage`, so no call-site changes). Streaming chat (no usage report) is charged an estimate (~4 chars/token).

### AI provider quota tracking (shared by all instances)
`aiProviderQuota` records requests/tokens per `provider:model` per UTC day. A provider that answers **429** gets a cooldown (from `Retry-After`, clamped 10 s – 6 h) stored in the database; every instance reads it (20 s read-through cache — an optimisation, not a counter) and tries cooling providers **last** (never drops them). A long `Retry-After` (> 5 s) now fails over immediately instead of sleeping up to 2×30 s. Admin-only tRPC `system.providerQuota` shows today's usage. The ZeroGPU Space uses the same mechanism (`hf-zerogpu`).

### Expiry and cleanup
* `GET /api/maintenance/cleanup` (Vercel Cron, daily 03:17 UTC, header `Authorization: Bearer $CRON_SECRET`, disabled with 404 unless `CRON_SECRET` ≥ 16 chars, constant-time compare) deletes in bounded batches: expired counters, idle slots (> 1 h), provider rows > 60 days, `aiRequests` > 90 days, `usageCounters` > 13 months.
* The limiter also runs a tiny opportunistic cleanup (0.5 % of admitted requests).

### Failure behaviour (production)

| Situation | Expensive policies (AI chat/notes/revision/quiz/flashcards/research/ask-document, URL summary, external search, upload, TTS, **aiTokens**) | Cheap policies (`api`, `ipUnauthenticated`, `auth`) |
|---|---|---|
| Database error, timeout, **tables not migrated** | **denied, HTTP 503** + `Retry-After: 30` (fail **closed**) | allowed (fail open; the app needs the same database) |
| Concurrency slot backend error | **denied** | allowed |
| In-process counters | **never used** — `RATE_LIMIT_BACKEND=memory` is ignored in production | – |

Why `ipUnauthenticated`/`auth` are cheap: they protect login bootstrapping (`/api/auth/supabase-config`) and failed-token throttling; failing closed would lock every user out during a database blip.

Statement-level safety: 2.5 s timeout per statement, automatic retry (≤ 4, jittered) on deadlock / lock-wait / TiDB write-conflict (all statements are single autocommit statements, so a victim is fully rolled back and a retry is safe), bounded pool queue (`queueLimit: 50`).

## 3. Evidence

All run on a **real MariaDB 11.4.5** server (the repository's drizzle migrations `0000`–`0006` were applied to it), by `server/security/rateLimit.db.test.ts`:

| Property | Test | Result |
|---|---|---|
| Migration 0006 valid SQL; schema == DDL constant | column comparison | ✅ |
| Exactly `limit` sequential requests; sane `Retry-After` | limit 5 | ✅ |
| Denied requests don't consume; lazy window reset | counts + rolled `w0Start` | ✅ |
| Check-only never writes | row count = 0 | ✅ |
| Multi-window all-or-nothing | minute 3 / day 5, counts verified in the table | ✅ |
| **Atomic across independent "instances"** | **400 concurrent requests, 4 separate pools/stores, limit 50 → exactly 50 allowed** | ✅ |
| Atomic with two windows | 200 concurrent, minute 20 / day 30 → 20 | ✅ |
| Token-cost budgets + atomic `add()` | 3×40 vs 100; 200 concurrent adds = 200 | ✅ |
| Concurrency slots | 60 concurrent acquirers, max 2 → exactly 2; release; idempotent; stale-token release harmless; expired lease reclaimable | ✅ |
| Cleanup | removes expired/idle only, keeps live leases | ✅ |
| Facade on DB backend | per-minute limit, daily token budget, concurrency, **fail-closed/fail-open**, **no memory fallback** | ✅ |
| Provider quota | 100 concurrent writers → exact totals; 429 cooldown honoured by a fresh "instance"; expiry | ✅ |
| Maintenance | retention deletes for aiRequests/usageCounters/aiProviderQuota/limiter rows | ✅ |

Plus 25 unit tests (Redis/memory stores & facade), 5 integration tests for `llm.ts` + quota (fake SQL), HTTP-level tests (cleanup route auth, 429 path) and static guards (no `MemoryStore` outside the facade; production refuses memory).

**Not verified:** a run against **TiDB**. The SQL uses only MySQL-compatible constructs (`INSERT IGNORE`, `ON DUPLICATE KEY UPDATE`, `IF()`, `DIV`, `UNIX_TIMESTAMP()`, `UPDATE … LIMIT`-free conditional updates), but run the same suite against a throw-away TiDB **test** database before production:

```powershell
$env:TEST_DATABASE_URL = "mysql://USER:PASS@host:4000/studentgpt_ratelimit_test"   # the suite DROPS every table in it; name must contain "test"
pnpm vitest run server/security/rateLimit.db.test.ts
```

## 4. Cost / capacity (zero-budget reality check)

| Operation | DB statements (typical) |
|---|---|
| any authenticated tRPC call (`api` limit) | 1 UPDATE |
| AI request (chat, notes, quiz, …) | `api` 1 + token pre-check 1 (read) + policy 1 + slot 1–2 + release 1 + provider usage 1 + token charge 1 ≈ **7–8** |
| anonymous request | 1 UPDATE |

These are tiny single-row statements on primary keys, but **they are real database load**: every request now writes. On TiDB Cloud Serverless the free tier meters Request Units; a few thousand AI requests/day costs a small fraction of it, but a bot flood against anonymous endpoints would also cost RUs (bounded by the per-IP limit, 60/min/IP). If RU usage ever matters, raise the `api` window (`RATE_LIMIT_API_MINUTE`) or switch just the limiter to Redis (`RATE_LIMIT_BACKEND=redis`).

Throughput ceiling: the free AI quotas (a few hundred calls/day in total) are far below what this limiter can handle; the limiter is not the bottleneck.

## 5. Deploying it safely

1. **Apply migration `0006` before deploying the code** (`pnpm db:push`, or run `drizzle/0006_dazzling_tenebrous.sql` with a privileged user). Application users should not need DDL rights; auto-create (`RATE_LIMIT_AUTO_MIGRATE=true`) exists but is off by default in production.
2. If the code is deployed first, **expensive endpoints answer 503** (fail closed) until the tables exist; cheap endpoints keep working. The server logs `rate_limit_backend_error … apply drizzle migration 0006`.
3. Set `CRON_SECRET` (≥ 16 random chars) in Vercel to enable the daily cleanup (Vercel Cron sends it automatically).
4. Optional: `RATE_LIMIT_BACKEND=redis` + Upstash vars to use Redis instead (counts every attempt, no all-or-nothing, no provider quota — that part stays in the database).

## 6. Remaining limits / honest notes

* Hot rows: one row per `(policy, identity)`; a single abusive identity serialises on its own row only (that is the point), other users are unaffected.
* Serverless background work: accounting writes are awaited (≤ 3 s) rather than fire-and-forget because Vercel may freeze the function after the response.
* The ZeroGPU Space still has its own quota (not a number the database can know); the cooldown mechanism reacts to its refusals.
* `remaining` is not computed for admitted requests on the database backend (`-1`); it is only reported on denial headers.
* Token charges can overshoot a user's daily budget by at most one request (admission is "under limit", charge is "actual usage").
