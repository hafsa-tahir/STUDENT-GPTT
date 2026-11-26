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
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | **strongly recommended** | Distributed rate limiting. Without them limits fall back to per-instance memory (still enforced, but **not** shared across serverless instances). |
| `RATE_LIMIT_FAIL_CLOSED` | no | `true`: if Redis is configured but unreachable, expensive endpoints answer 503 instead of using per-instance memory limits. |
| `RATE_LIMIT_<POLICY>_<WINDOW>` | no | Per-limit override, see §4. |
| `UPLOAD_MAX_PDF_MB` (25), `UPLOAD_MAX_JSON_MB` (6), `UPLOAD_MAX_PAGES` (500), `UPLOAD_MAX_EXTRACTED_CHARS` (1500000), `UPLOAD_MAX_PAGE_IMAGES` (4), `UPLOAD_MAX_PAGE_IMAGE_KB` (1500), `UPLOAD_PARSE_TIMEOUT_MS` (25000) | no | Upload limits. **Vercel rejects request bodies above ~4.5 MB at the platform level**, so the effective cap on Vercel is lower than `UPLOAD_MAX_PDF_MB`; the browser already extracts text for large PDFs and sends only that. |
| `TTS_CLOUD_ENABLED` | no | `false` disables cloud narration (narration text is sent to Google Translate TTS / StreamElements). Browser SpeechSynthesis keeps working. |
| `HF_TOKEN`, `CUSTOM_MODEL_API_URL` | no | Server-side only. Use a **private** Hugging Face Space together with `HF_TOKEN` to stop third parties using your Space. |
| `OPENROUTER_API_KEY`, `GROQ_API_KEYS`, `GEMINI_API_KEYS`, `SERPAPI_KEY`, `YOUTUBE_DATA_API_KEY` | per feature | Server-side only. |
| `VITE_FRONTEND_FORGE_API_KEY` | no | Embedded in the browser bundle by design (Maps). Use a restricted, non-privileged key or leave empty. |

`.env.example` documents all of these with empty values.

## 2. Redis (Upstash) setup

1. Create a free Upstash Redis database (region close to your Vercel region).
2. Copy the **REST** URL and **REST** token into `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` in Vercel.
3. Counters use the REST `multi-exec` endpoint (`INCR` + `EXPIRE NX` + `TTL`, atomic). Keys are `rl:<policy>:<window>:<sha256(identity)>:<windowIndex>`; raw user ids/IPs are never stored.
4. **Not yet verified against a live Upstash instance** (only against a faithful fake) — verify on staging (see the deployment checklist).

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

These are starting points. They were chosen against the free AI quotas the app uses (roughly a few hundred AI calls per day in total), not as business rules. Every denied request returns HTTP **429** (or **503** when fail-closed) with `Retry-After`, `RateLimit-Limit`, `RateLimit-Remaining`. Denied requests still count against their windows (stricter against hammering).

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
* Hugging Face: make the Space private and set `HF_TOKEN` (see risk SEC-25).
* GitHub: enable branch protection, Dependabot alerts, secret scanning + push protection, and require the **Security** workflow on pull requests.

