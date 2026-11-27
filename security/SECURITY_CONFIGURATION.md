# StudentGPT — Security Configuration Reference

No secret values appear in this document. Configure secrets only in Vercel **Project → Settings → Environment Variables** (Production + Preview), never in Git.

## 1. Environment variables

| Variable | Required | Purpose / notes |
|---|---|---|
| `DATABASE_URL` | yes | `mysql://user:pass@host:4000/db`. TLS with certificate verification is **always on in production** (`NODE_ENV=production` or `VERCEL` set). |
| `DB_SSL_CA` | no | PEM CA bundle (use `\n` for newlines) only for providers with a private CA. TiDB Cloud presents a publicly trusted certificate, so it is normally **not** needed. |
| `DB_SSL_INSECURE_DEV` | dev only | `true` skips certificate verification for a *remote dev* DB. **Ignored in production.** Local `localhost` databases run without TLS in development. |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | yes | Public by design (the anon key is protected by RLS). Also exposed to the browser as `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`. |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | **Server only.** Bypasses RLS. Never prefix with `VITE_`, never put in client code, CI build steps or logs. |
| `SUPABASE_STORAGE_BUCKET` | no | Default `studentgpt-storage`. Must be a **private** bucket (see §3). |
| `JWT_SECRET` | legacy | Only used by the legacy OAuth session cookie. Must be a long random value if that flow is used. |
| `ALLOWED_ORIGINS` | no | Comma-separated exact origins allowed by CORS in addition to `https://student-gptt.vercel.app` (e.g. a custom domain). `*` and `null` are ignored on purpose. |
| `TRUST_PROXY` | no | `true` only when running outside Vercel behind exactly one trusted reverse proxy. |
| `RATE_LIMIT_BACKEND` | no | `database` (default in production: the existing MySQL/TiDB — **apply migration `0006` before deploying**), `redis` (optional alternative, needs the Upstash variables), `memory` (development/tests only; **ignored in production**). |
| `RATE_LIMIT_AUTO_MIGRATE` | no | `true` creates the rate-limit tables with `CREATE TABLE IF NOT EXISTS` on first use. Default: on in development, **off in production** (least-privilege DB users have no DDL rights). |
| `CRON_SECRET` | recommended | ≥ 16 random characters. Enables the daily cleanup route `GET /api/maintenance/cleanup` (Vercel Cron sends it as `Authorization: Bearer …`). Without it the route answers 404. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | optional | Only used when `RATE_LIMIT_BACKEND=redis`. |
| `AI_PROVIDER_TRACKING`, `AI_REQUESTS_RETENTION_DAYS` (90), `PROVIDER_QUOTA_RETENTION_DAYS` (60) | no | Provider quota tracking switch and cleanup retention. |
| `RATE_LIMIT_<POLICY>_<WINDOW>` | no | Per-limit override, see §4. |
| `UPLOAD_MAX_PDF_MB` (25), `UPLOAD_MAX_JSON_MB` (6), `UPLOAD_MAX_PAGES` (500), `UPLOAD_MAX_EXTRACTED_CHARS` (1500000), `UPLOAD_MAX_PAGE_IMAGES` (4), `UPLOAD_MAX_PAGE_IMAGE_KB` (1500), `UPLOAD_PARSE_TIMEOUT_MS` (25000) | no | Upload limits. **Vercel rejects request bodies above ~4.5 MB at the platform level**, so the effective cap on Vercel is lower than `UPLOAD_MAX_PDF_MB`; the browser already extracts text for large PDFs and sends only that. |
| `TTS_CLOUD_ENABLED` | no | `false` disables cloud narration (narration text is sent to Google Translate TTS / StreamElements). Browser SpeechSynthesis keeps working. |
| `HF_TOKEN`, `CUSTOM_MODEL_API_URL` | no | Server-side only. Use a **private** Hugging Face Space together with `HF_TOKEN` to stop third parties using your Space. |
| `OPENROUTER_API_KEY`, `GROQ_API_KEYS`, `GEMINI_API_KEYS`, `SERPAPI_KEY`, `YOUTUBE_DATA_API_KEY` | per feature | Server-side only. |
| `VITE_FRONTEND_FORGE_API_KEY` | no | Embedded in the browser bundle by design (Maps). Use a restricted, non-privileged key or leave empty. |

`.env.example` documents all of these with empty values.

## 2. Rate-limit backend (database by default; Redis optional)

* **Default (production): your existing MySQL/TiDB.** Counters are atomic conditional `UPDATE`s on `rateLimitCounters` (all windows of a policy in one statement, database clock), concurrency leases live in `rateLimitSlots`, AI provider usage/cooldowns in `aiProviderQuota`. Raw ids/IPs/e-mails are never stored (sha256 bucket keys). Full design, evidence and limits: [RATE_LIMITING_DESIGN.md](RATE_LIMITING_DESIGN.md).
* **Apply migration `drizzle/0006_dazzling_tenebrous.sql` before deploying** (`pnpm db:push`). Until the tables exist, expensive endpoints answer **503** (fail closed); cheap ones keep working.
* **Fail-closed matrix:** database/Redis errors deny all *expensive* policies (503, `Retry-After: 30`) and allow the cheap ones (`api`, `ipUnauthenticated`, `auth`). There is **no in-memory fallback in production**; `RATE_LIMIT_BACKEND=memory` is ignored there.
* **Cleanup:** Vercel Cron calls `/api/maintenance/cleanup` daily (`vercel.json` `crons`). Set `CRON_SECRET`. It deletes expired counters, idle slots, provider rows > 60 days, `aiRequests` > 90 days and `usageCounters` > 13 months.
* **Optional Redis:** create an Upstash DB, set `UPSTASH_REDIS_REST_URL/TOKEN` and `RATE_LIMIT_BACKEND=redis`. Redis counts every attempt (including denied ones) and has no all-or-nothing window semantics; provider quota tracking always stays in the database.

## 3. Supabase private storage

* The bucket named by `SUPABASE_STORAGE_BUCKET` **must be private**. At the time of this audit the live bucket `studentgpt-storage` reported `public: true` (read-only check via `getBucket`). **Owner action required** — see the migration procedure in `SECURITY_DEPLOYMENT_CHECKLIST.md`.
* Object keys are user-scoped: `private/student-documents/<userId>/<uuid>-<name>.pdf` and `users/<userId>/research-exports/<briefId>/<ts>-<name>.md`. The server validates every key (no `..`, no absolute paths, allowed prefixes only) and checks `<userId>` equals the caller.
* Downloads are issued only as signed URLs with a 60 s lifetime (hard-capped at 10 min) after an ownership check. Signed URLs are never stored in the database (only `storageKey` is).
* Recommended RLS policy for `storage.objects` (defence in depth — the server uses the service role, so direct client access must be denied):

```sql
-- No direct client access to the private bucket: deny everything for anon/authenticated roles.
-- (Do NOT create permissive policies for this bucket. Service-role requests bypass RLS.)
alter table storage.objects enable row level security;
-- Verify there are no policies granting access to bucket_id = 'studentgpt-storage':
select policyname, roles, cmd, qual from pg_policies
 where schemaname = 'storage' and tablename = 'objects';
```

* Also enable RLS on any Supabase `public` tables you create; the application's own data lives in MySQL/TiDB and is protected by server-side ownership checks.

## 4. Rate limits (defaults; all overridable)

Override pattern: `RATE_LIMIT_<POLICY>_<WINDOW>=<limit>` (policy and window upper-case), e.g. `RATE_LIMIT_AICHAT_DAY=200`.

| Policy | Applies to | Limits (per user unless noted) | Concurrent |
|---|---|---|---|
| `api` | every authenticated tRPC call | 120 / minute | – |
| `ipUnauthenticated` | anonymous tRPC calls, `/api/auth/*`, `/api/oauth/*` (per IP) | 60 / minute | – |
| `auth` | **failed** token validations (per IP) | 10 / 15 min | – |
| `aiChat` | `chat.send`, `chat.regenerate`, `/api/chat/stream` | 10 / min, 100 / day | 2 |
| `notes` | `notes.generate` | 10 / hour, burst 3 / min | 2 |
| `revision` | `revision.generate` | 10 / hour, burst 3 / min | 2 |
| `quiz` | `quizzes.generate` | 15 / hour, burst 4 / min | 2 |
| `flashcards` | `flashcards.generate` | 15 / hour, burst 4 / min | 2 |
| `research` | `research.synthesize`, `research.exportDocument` | 10 / hour, burst 3 / min | 2 |
| `externalSearch` | `research.videos`, `research.community` | 60 / hour, 10 / min | – |
| `urlSummary` | `research.summarizeSourceUrl` | 20 / hour, 5 / min | – |
| `askDocument` | `notes.askDocument` | 30 / hour, 6 / min | 2 |
| `upload` | `POST /api/documents/upload` | 10 / hour, 3 / min | – |
| `tts` | `POST /api/tts` | 20 / minute | – |
| `aiTokens` | per-user **daily AI token budget** (checked before every AI procedure, charged from the provider's usage report) | 100 000 tokens / day (`RATE_LIMIT_AITOKENS_DAY`) | – |

These are starting points. They were chosen against the free AI quotas the app uses (roughly a few hundred AI calls per day in total), not as business rules. Every denied request returns HTTP **429** (or **503** when fail-closed) with `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`. On the database backend a denied request does **not** consume quota (all windows are checked and incremented in one atomic statement).

Client IP: on Vercel the platform-set `x-vercel-forwarded-for` header is used; elsewhere `req.ip` (with `trust proxy` enabled only via `VERCEL`/`TRUST_PROXY`). A forged `X-Forwarded-For` is never trusted.

## 5. CORS

* Allowed: `https://student-gptt.vercel.app` (always), anything in `ALLOWED_ORIGINS`, and (outside production) `http://localhost:3000|3001|5173`, `http://127.0.0.1:3000|5173`.
* **Android origin:** `capacitor.config.json` sets `server.url = https://student-gptt.vercel.app`, so the WebView's origin *is* the production origin; no extra origin is needed. If you ever switch the app to bundled assets, add `https://localhost` (Capacitor's default Android scheme) to `ALLOWED_ORIGINS`.
* Requests with an unapproved `Origin` (and `Origin: null`) get **403**. Methods `GET, POST, OPTIONS`; headers `Content-Type, Authorization, x-file-name, x-subject-id, trpc-accept`. `Vary: Origin` is always set. `Access-Control-Allow-Credentials` is sent only to approved origins.
* An `https` origin whose host equals the request `Host` is also accepted (lets Vercel preview deployments call themselves).
* CORS is not authorization: every route still authenticates the Bearer token.

## 6. Security headers

Sent by Express (`server/security/http.ts`) **and** by Vercel (`vercel.json`) so they cover static frontend and API responses:

* `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), geolocation=(), payment=(), usb=(), microphone=(self)`, `Strict-Transport-Security: max-age=63072000; includeSubDomains`.
* API (`/api/*`): `Cache-Control: no-store` and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'`.
* Frontend: `Content-Security-Policy-Report-Only` (no `unsafe-eval`, no `unsafe-inline` for scripts, `object-src 'none'`, `frame-ancestors 'none'`; allows Supabase, Google Fonts, and `cdnjs.cloudflare.com` for the PDF.js worker). It is **Report-Only on purpose**: it must be exercised in a browser against KaTeX, PDF.js, Supabase Auth and the Android WebView before enforcing. To enforce, rename the header key to `Content-Security-Policy` in `vercel.json` (and `securityHeadersMiddleware`) after a clean staging run. A drift test keeps `vercel.json` identical to the server constant.
* `X-Powered-By` is disabled.

## 7. Database TLS

`resolveDatabaseConfig()` (`server/db.ts`) validates `DATABASE_URL`, enforces `rejectUnauthorized: true` and TLS ≥ 1.2 in production, supports `DB_SSL_CA`, never echoes the connection string in errors, and bounds the pool wait queue (`queueLimit: 50`, `connectTimeout: 10 s`). When the pool is saturated or the DB is unreachable the API returns a controlled 503 message.

## 8. Required external settings summary

* Supabase: private bucket, no permissive storage policies, email confirmation ON, password-reset redirect URLs limited to `https://student-gptt.vercel.app/**`, Auth rate limits left at (or below) Supabase defaults, leaked-password protection ON (Supabase Auth settings).
* Vercel: all variables above in Production **and** Preview; do not expose `SUPABASE_SERVICE_ROLE_KEY` to Preview if Preview is public.
* Hugging Face: make the Space private and set `HF_TOKEN` (see risk SEC-11).
* GitHub: enable branch protection, Dependabot alerts, secret scanning + push protection, and require the **Security** workflow on pull requests.

## 9. Added in the final hardening pass

| Variable | Where | Purpose |
|---|---|---|
| `AI_PROVIDER_LIMITS` | Vercel (optional) | JSON daily caps enforced **before** each provider call, e.g. `{"gemini:*":{"rpd":1400},"groq:openai/gpt-oss-20b":{"rpd":900,"tpd":180000},"groq:openai/gpt-oss-120b":null}` (`null` removes a built-in default). Built-in defaults: the two Groq gpt-oss models at 950 requests / 190,000 tokens per UTC day. |
| `HF_SPACE_API_SECRET` | Vercel | Shared secret sent to the Hugging Face Space as its 4th input; must equal the Space secret `STUDENTGPT_API_SECRET`. Set it only **after** the updated Space is deployed. |
| `STUDENTGPT_API_SECRET` | Hugging Face Space secret | Enables request authentication in `app.py`. |
| `CLEANUP_TIME_BUDGET_MS` | Vercel (optional) | Time budget of the daily cleanup (default 8000). |
| `CRON_SECRET` | Vercel **Production** (and Preview for manual tests) | = 16 chars; enables `GET /api/maintenance/cleanup`. |
| `RUN_LIVE_CREDENTIAL_TESTS=1`, `RUN_FLUTLAB_IMPORT_CHECK=1` | local shell only | opt-in live checks (never in CI) |
| `TEST_DATABASE_URL`, `TEST_DATABASE_CONFIRM_DROP` | local shell / CI only | throw-away **test** database for `pnpm test:db`; the DB name must end with `_test` and the confirm value must equal it. **Never** set them in Vercel. |

Behaviour summary: expensive AI/upload/search/TTS endpoints fail **closed** (503) when the limiter database is unavailable; `api`, anonymous and `auth` limits drop to a strict per-instance cap (25 % / 25 % / 50 % of normal); provider caps fail open on a database error only (per-user limits remain closed); every LLM call carries the untrusted-content security rule and delimited documents; AI JSON is bounded and validated.
