# StudentGPT — Security Audit Report

Scope: repository `hafsa-tahir/STUDENT-GPTT` at commit `7d16807` (branch `security/hardening` carries the fixes; **not pushed, not deployed**). Frameworks: OWASP Top 10 and OWASP API Security Top 10. Method: manual source review of the files listed in the task, grep-based pattern audits, git-history secret scan, dependency audit, and read-only live checks (Supabase bucket visibility, real-network SSRF behaviour). No aggressive scans or load were run against production.

Legend for **Status**: ✅ fixed & tested · 🟡 fixed in code, live verification still required · 🔴 needs owner action · ⚪ accepted / informational.

## Summary

| Severity | Found | Fixed in code | Needs live verification / owner action |
|---|---|---|---|
| Critical | 3 | 3 | 0 (bucket verified private) |
| High | 9 | 9 in code | 3 owner actions: SEC-11 (redeploy Space + secrets), SEC-06 TiDB run, CSP enforcement |
| Medium | 16 | 16 in code | 1 owner action (SEC-32 least-privilege DB user) |
| Low | 4 | 2 | 2 (accepted/not changed) |
| Informational | 2 | – | – |
| **Total** | **34** | | |

Dependencies (separate): `pnpm audit --prod` went from **2 critical / 12 high / 32 moderate / 12 low** to **0 critical / 0 high / 26 moderate / 9 low** (see §3).

## 1. Findings

| ID | Sev | Finding | Affected | Status |
|---|---|---|---|---|
| SEC-01 | Critical | **SSRF**: `summarizeSourceUrl()` fetched any user URL server-side (loopback, private nets, cloud metadata, redirects, no size/time limits) | `server/researchService.ts` | ✅ |
| SEC-02 | Critical | **Private documents served via public URLs**: `getPublicUrl()` used for "signed" URLs; live bucket `studentgpt-storage` reports `public: true` | `server/storage.ts`, `documentService.ts`, `researchService.ts` | ? code fixed; **bucket verified private on 2026-11-27** (`getBucket ? public:false`, read-only check) |
| SEC-03 | Critical | **Unauthenticated `/manus-storage/*` proxy** with path traversal into local files (`path.join(dir, key)` + `sendFile`), public caching, redirect to public URL | `server/_core/storageProxy.ts` | ✅ |
| SEC-04 | High | **CORS reflected any Origin with credentials**, wildcard fallback | `server/app.ts` | ✅ |
| SEC-05 | High | **DB TLS certificate verification disabled** (`rejectUnauthorized:false`), unbounded pool queue | `server/db.ts` | ? strict TLS verified live against the real TiDB (v8.5.3) on 2026-11-27 |
| SEC-06 | High | **No rate limiting** on AI/upload/TTS/URL endpoints; chat counter was read-modify-write (racy) and monthly cap raised to 1,000,000 | routers, `app.ts`, `chatService.ts` | ?? fixed with a **database-backed** limiter: atomic, fail-closed for expensive endpoints, strict degraded cap for cheap ones, provider quotas reserved **before** inference. Tested on real MariaDB 11.4 + (CI) MySQL 8; **TiDB run still required** � [TIDB_TEST_DATABASE.md](TIDB_TEST_DATABASE.md), [RATE_LIMITING_DESIGN.md](RATE_LIMITING_DESIGN.md) |
| SEC-07 | High | **Unauthenticated `/api/tts`** (GET, text in URL → logs/proxies), forwards to third parties, `Cache-Control: public`, unbounded buffering | `server/app.ts` | ✅ |
| SEC-08 | High | **Excessive body limits** (50 MB JSON/urlencoded globally, 25 MB raw, unbounded `for await (chunk of req)`) | `server/app.ts` | ✅ |
| SEC-09 | High | **Stored XSS vector**: research source URLs validated with `z.string().url()` (accepts `javascript:`) and rendered in `<a href>` | `routers.ts`, `client/.../Research.tsx` | ✅ |
| SEC-10 | High | **Internal error leakage**: raw `error.message` (SQL, provider bodies, paths) returned to clients; auth failure reasons (`Auth Error: …`) sent to client; 404 reflected request path; Express handler returned `err.message` | `routers.ts`, `_core/trpc.ts`, `app.ts` | ✅ |
| SEC-11 | High | **Hugging Face Space is public/unauthenticated** — anyone can spend its GPU quota or send arbitrary prompts | `model-training/hf-space/app.py` | ?? code now supports Space authentication (shared secret `STUDENTGPT_API_SECRET` ? `HF_SPACE_API_SECRET`, hmac-verified, input-size cap). ?? owner must redeploy the Space files and set both secrets (see checklist) |
| SEC-12 | High | Vulnerable runtime dependencies (see §3) incl. critical `proxy-addr` (IP spoofing; relevant to rate-limit client IP) | `package.json` | ✅ (0 critical/high now) |
| SEC-13 | Medium | **IDOR on parent references**: upload `subjectId`, `updateDocumentSubject`, `recordActiveStudyTime.subjectId` accepted another user's subject id | `documentService.ts`, `db.ts` | ✅ |
| SEC-14 | Medium | Missing security headers (CSP, HSTS, nosniff, frame-ancestors, Referrer/Permissions-Policy), `X-Powered-By` | `app.ts`, `vercel.json` | 🟡 CSP is Report-Only until verified in a browser |
| SEC-15 | Medium | Auth: user row upserted (DB write) on **every** request; display name overwritten with `null`; no throttling of failed token validations; unvalidated token shape caused outbound calls | `server/_core/context.ts` | ✅ |
| SEC-16 | Medium | Hard-coded personal e-mail "dev user" in server **and** client auth code (dead code, but an auth-bypass pattern and PII) | `_core/context.ts`, `SupabaseAuthContext.tsx` | ✅ removed |
| SEC-17 | Medium | File upload: extension/MIME trusted, non-PDF silently replaced by a placeholder PDF, no page/text/image caps, no parse timeout, raw parser error text stored | `documentService.ts`, `app.ts` | ✅ |
| SEC-18 | Medium | **No silent local-disk fallback is acceptable in prod**: uploads fell back to ephemeral `/tmp` and still "succeeded"; objects were `upsert:true` (replaceable) | `server/storage.ts` | ✅ |
| SEC-19 | Medium | Deleting a document removed DB rows but **left the stored file** | `documentService.ts` | ✅ |
| SEC-20 | Medium | Unbounded chat history sent to LLM; document excerpts given to the model without an "untrusted data" instruction (prompt injection) | `chatService.ts` | ? untrusted-content delimiters + a fixed security rule on every LLM call (notes, revision, quiz, flashcards, document Q&A, chat, research) |
| SEC-21 | Medium | CI deploy workflow exposed `SUPABASE_SERVICE_ROLE_KEY` to the build step; actions pinned to mutable tags | `.github/workflows/deploy.yml` | ✅ key removed from build; new workflow uses commit-pinned actions. `deploy.yml` actions still tag-pinned and it still auto-deploys to Netlify on every push to `main` (pre-existing; owner decision) |
| SEC-22 | Medium | Android: `cleartext: true`, `allowBackup=true`, no explicit mixed-content/debug settings | `capacitor.config.json`, `AndroidManifest.xml` | ✅ |
| SEC-23 | Medium | "View document" anchors pointed at an authenticated endpoint **without** an Authorization header (cannot work with Bearer auth) | `Documents.tsx`, `SubjectActivityModal.tsx` | ✅ replaced with authenticated signed-URL open |
| SEC-24 | Medium | LLM JSON outputs are parsed leniently (`safeParseJSON` + coercion), not validated against strict server schemas everywhere | `server/_core/llm.ts`, services | ? output bounded & sanitised in `safeParseJSON` (size, depth, breadth, prototype-pollution keys); quiz and flashcards validated with strict zod schemas (invalid items dropped, correct answer must be one of 4 distinct options); other features normalised by existing typed normalisers on top of the bounded data |
| SEC-25 | Low | Session cookie `SameSite=None` (legacy OAuth cookie; API uses Bearer tokens, so no CSRF surface) | `_core/cookies.ts` | ✅ Lax + forced Secure in prod (existing logout test updated accordingly) |
| SEC-26 | Low | Mass-assignment risk on profile update (spread of validated input) | `db.ts` | ✅ explicit allow-list |
| SEC-27 | Low | Android `<access origin="*"/>` (Cordova whitelist) and FileProvider `external-path path="."` | `res/xml/*.xml` | ⚪ not changed — cannot be regression-tested here; recommend narrowing |
| SEC-28 | Low | `*.secrets.test.ts` call live provider APIs with real keys and fail without them | `server/*.secrets.test.ts` | ? live-credential tests are now explicit opt-in (`RUN_LIVE_CREDENTIAL_TESTS=1`) instead of failing |
| SEC-29 | Info | Supabase **anon** key is embedded in the frontend bundle (verified `role=anon`; public by design). No service-role key in bundle | `dist/public/assets` | ⚪ |
| SEC-30 | Info | Supabase session tokens live in `localStorage` (supabase-js default): any future XSS could read them | client | ⚪ mitigated by escaping/CSP; consider PKCE + httpOnly cookies later |
| SEC-31 | Medium | **`.vercelignore` did not exclude `.env`** � the Vercel CLI only ignores `.env.local`/`.env.*.local` by default, so a CLI deploy could upload the local `.env` with real keys; the working copy also dropped the `android`, `uploads`, `dist`, `.vercel`, `.tools` exclusions (more files, local uploads shipped) | `.vercelignore` | ? hardened (see �5) |
| SEC-32 | Medium | **Runtime DB user has administrator privileges** (`CREATE, DROP, ALTER, SUPER, CREATE USER, FILE, �` observed read-only via `SHOW GRANTS`) � an SQL-injection or leaked `DATABASE_URL` could drop tables or create users | TiDB account | ?? create `SELECT/INSERT/UPDATE/DELETE`-only user ([TIDB_TEST_DATABASE.md](TIDB_TEST_DATABASE.md) �5) |
| SEC-33 | Medium | **AI provider quotas were only recorded after the call**, so a burst could still exhaust a free provider quota | `server/_core/llm.ts` | ? atomic reservation before every capped provider call (100 concurrent / cap 10 ? exactly 10 on a real DB) |
| SEC-34 | Medium | **Cheap limits (`api`, anonymous, `auth`) failed fully open** when the limiter database errored ? unlimited login/API attempts during an outage or induced failure | `server/security/rateLimit.ts` | ? strict per-instance degraded cap (25 % / 50 % of normal) |

## 2. Details for Critical/High items

### SEC-01 SSRF
* **Original:** `fetch(url)` on a user-supplied string (the tRPC input was `z.string().url()`): could reach `127.0.0.1`, `169.254.169.254`, RFC1918 hosts, follow redirects, read unlimited bodies.
* **Impact:** internal service/metadata access, credential theft, port scanning, memory/time exhaustion.
* **Fix:** `server/security/ssrf.ts` — http(s) only, no embedded credentials, host-name denylist (`localhost`, `*.internal`, `*.local`…), WHATWG parsing (so `2130706433`, `0x7f.1`, `0177.0.0.1`, `127.1` are normalised then blocked), all DNS answers must be public, **connection is pinned to the validated IP** (SNI/Host set to the original name, TLS verification on), redirects handled manually with full re-validation per hop (max 3), total timeout, streaming byte cap (aborts before buffering), content-type allow-list, `Accept-Encoding: identity`, only fixed headers (no cookies/Authorization forwarded), generic user messages. Input schema is now http(s)-only.
* **Evidence:** 119 unit tests (private/loopback/link-local/metadata/IPv6/IPv4-mapped/alt-encodings, malicious redirects, DNS-rebinding simulation, oversize/mid-stream abort, timeouts, no info leakage) + a live run of the real http/https requester: `https://example.com` allowed (200); `127.0.0.1`, `localhost`, `169.254.169.254`, `[::1]`, `2130706433`, `file://`, URL with credentials all blocked.

### SEC-02 / SEC-03 Storage
* **Original:** `getPublicUrl()` returned permanent public URLs; the "signed URL" function was not signed; `/manus-storage/*` served files with no auth, joined user input into filesystem paths and cached publicly.
* **Impact:** any party with an object URL can read a student's PDF forever; arbitrary local file read via traversal (code path; not exploited).
* **Fix:** private-bucket model with ownership-bound keys (`private/student-documents/<id>/…`, `users/<id>/…`), strict key validation, `upsert:false`, 60 s signed URLs only (never a public fallback), production fails closed (`StorageUnavailableError`) instead of using ephemeral disk, storage proxy now requires a session + key-owner match + signed-URL redirect (dev-only local file with containment check), objects removed on document delete.
* **Evidence:** 24 mocked-Supabase tests (traversal variants, ownership, TTL clamping, no `getPublicUrl`, no local write in prod). **Live:** read-only `getBucket` shows the bucket is still `public: true` → the owner must follow the migration in `SECURITY_DEPLOYMENT_CHECKLIST.md`.

### SEC-04 CORS, SEC-14 headers
Strict allow-list middleware (production origin + `ALLOWED_ORIGINS`; dev origins only outside production; `null`/`*` never), 403 for others, `Vary: Origin`, restricted methods/headers. Headers in Express and `vercel.json`. Verified by 18 HTTP-level tests against the real app (approved/unapproved/null origins, preflight, headers, 401s, body cap, 404 non-reflection, 429).

### SEC-05 Database TLS
`resolveDatabaseConfig()` enforces `rejectUnauthorized: true` + TLS ≥ 1.2 in production (the dev override is ignored there), validates the URL, never echoes it, `queueLimit: 50`. 5 unit tests. **Not verified live**: the strict handshake against the real TiDB host could not run here (`getaddrinfo EAI_AGAIN`, local DNS). TiDB Cloud uses a publicly trusted certificate, so it is expected to work — confirm on staging before production.

### SEC-06 Rate limiting
Originally an Upstash-only design with an in-memory fallback; replaced with a **database-backed** limiter on the existing MySQL/TiDB (migration `0006`): one atomic conditional `UPDATE` checks and increments every window of a policy (all-or-nothing, database clock), token-scoped concurrency leases, a per-user daily AI token budget, shared AI provider quota/cooldown tracking, daily cleanup (Vercel Cron). Expensive endpoints **fail closed** (503) when the database is unavailable or the tables are missing; production never uses in-process counters. Verified on a real MariaDB 11.4.5 server: 400 concurrent requests over 4 independent connection pools with limit 50 → exactly 50 admitted; plus slot/lease, cleanup, fail-closed and provider-quota tests. Redis remains an optional backend. **Not verified on TiDB yet.**

### SEC-07 TTS
Authenticated `POST`, 300-char cap, per-user limit, fixed provider hosts, `redirect:'error'`, audio content-type check, 2 MB streaming cap, `Cache-Control: private, no-store`, GET removed, client updated (blob playback; browser SpeechSynthesis path untouched). **Privacy note:** narration text still goes to Google Translate TTS / StreamElements; set `TTS_CLOUD_ENABLED=false` to stop that.

### SEC-11 Hugging Face Space
`model-training/hf-space/app.py` exposed an unauthenticated public Gradio API; the Space is also what the app calls first. **Code change (this pass):** `predict()` now takes a 4th hidden input `api_secret` and verifies it with `hmac.compare_digest` (`auth.py`, unit-tested with `python model-training/hf-space/test_auth.py`) against the Space secret `STUDENTGPT_API_SECRET`; prompts over 60,000 characters are rejected before any GPU time is used. The server (`callGradioZeroGpuSpace`) sends `HF_SPACE_API_SECRET` as that 4th input only when it is configured (so the order matters: **redeploy the Space first**, then set the server variable) and keeps sending `HF_TOKEN` as the bearer token. Remaining owner action: upload `app.py` + `auth.py`, add the Space secret, set the Vercel variables, optionally make the Space private. Not testable here without deploying to Hugging Face.

## 3. Dependency audit (`pnpm audit --prod`)

| Stage | Critical | High | Moderate | Low |
|---|---|---|---|---|
| Before | 2 | 12 | 32 | 12 |
| After | **0** | **0** | 26 | 9 |

Actions (all within semver ranges except one 0.x minor): removed unused `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (no source imports; eliminated critical `fast-xml-parser`); `drizzle-orm` 0.44.6 → 0.45.4 (SQL-identifier escaping fix), `mysql2` → 3.24.x (auth-plugin downgrade fix), `express` 4.21.2 → 4.22.3, `axios` → 1.21.x, `zod` → 4.6.x, `@trpc/*` → 11.31.x, `@capacitor/cli` → 8.6.x, `nanoid` → 5.1.16, plus `pnpm.overrides` for `proxy-addr ^2.0.8`, `lodash`/`lodash-es ^4.18.0`, `brace-expansion@^5 → ^5.0.11`. **Risk:** the drizzle/mysql2/trpc bumps are type-checked, unit-tested and build cleanly, but database behaviour could not be exercised live — verify on staging. Remaining moderate/low findings are mostly dev/CLI tooling (Capacitor CLI chain) and were left to avoid risky major bumps; re-check in CI. Express 5 (`5.x`) and `@trpc/react-query` deprecation notice (migration to `@trpc/tanstack-react-query`) were deliberately **not** adopted.

## 4. Remaining risks (honest list, final)

1. **TiDB execution of the DB test suite** (`pnpm test:db`) has not been done � needs a throw-away TiDB database ([TIDB_TEST_DATABASE.md](TIDB_TEST_DATABASE.md)). Verified live read-only instead: strict TLS, TiDB v8.5.3, pessimistic mode, all SQL functions used.
2. **Migration 0006 is not applied in production** (read-only check: `__drizzle_migrations` holds 0000�0005). Apply it **before** deploying, otherwise expensive endpoints answer 503.
3. **`CRON_SECRET` must be set for the Production environment** (Preview alone is not enough: Vercel only runs cron jobs on production deployments).
4. HF Space still public until the owner redeploys it with the secret (SEC-11). Prompt-injection controls reduce but cannot eliminate model manipulation; the model has no tools and every output is bounded/validated/escaped.
5. SEC-32: runtime DB user has administrator rights.
6. CSP is Report-Only until verified in browsers/WebView; Android `<access origin="*"/>` + broad FileProvider path unchanged; no APK built/tested.
7. ~~`deploy.yml` (Netlify) auto-deploys every push to `main`~~ — resolved 2026-12-15: Netlify workflow, `netlify.toml`, Netlify function and `render.yaml` removed; Vercel is the only deployment.
8. Tokens in `localStorage` (SEC-30).
9. Functional regression verified at unit/HTTP/build level and by a mocked-network flow, **not** by a logged-in browser session.
10. RU consumption on TiDB is an estimate (10�20 % of the free quota at 6,000 AI requests/day), not a measurement.
11. Free-tier AI quotas bound total throughput; Gemini/OpenRouter have no built-in caps (configure `AI_PROVIDER_LIMITS` if needed).

## 5. `.vercelignore` review

* HEAD version: excluded `**/node_modules .git .vercel .tools .manus-logs android uploads dist` + model weights. The uncommitted working copy replaced `**/node_modules` by `node_modules` (nested ones would be uploaded) and removed `.vercel .tools .manus-logs android uploads dist`: uploads more than 15,000 files (an earlier deploy failed on that limit), ships the local `uploads/` folder and a stale `dist/`.
* Neither version excluded `.env`: the Vercel CLI's built-in ignore list covers only `.env.local` / `.env.*.local`, so `vercel deploy` from this machine would have uploaded the real `.env`.
* Result: the file is now the HEAD list **plus** `scratch`, `.env`, `.env.*` (but `!.env.example`), `*.pem`, `*.key`, `*.log`. The previous working-copy version was saved to `scratch/vercelignore.user-edit.bak` (git-ignored) in case you intended one of the removals.
