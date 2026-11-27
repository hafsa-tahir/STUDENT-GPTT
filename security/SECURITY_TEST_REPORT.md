# StudentGPT — Security Test Report

Environment: Windows, Node 24, pnpm 10.4.1, vitest 2.1.9, branch `security/hardening` (base `7d16807`). No production systems were attacked or load-tested.

## 0. Final verification (release candidate, 2026-11-27)

| Command | Result |
|---|---|
| `pnpm exec tsc --noEmit` | **Pass**, no errors |
| `pnpm vitest run` **with** a real database (MariaDB 11.4.5, `TEST_DATABASE_URL` + `TEST_DATABASE_CONFIRM_DROP`, `--no-file-parallelism`) | **354 passed � 0 failed � 6 skipped** (the 6 are explicit opt-in live checks: `RUN_LIVE_CREDENTIAL_TESTS=1`, `RUN_FLUTLAB_IMPORT_CHECK=1`, `RUN_OPENROUTER_LIVE_TESTS=1`) |
| `pnpm vitest run` **without** a database (what a laptop/CI without DB sees) | **317 passed � 0 failed � 43 skipped** (37 DB-gated + the same 6 opt-in) |
| Database suites alone (`pnpm test:db`) | `rateLimit.db.test.ts` 31 tests (28 real-SQL + 3 unit) and `authz.integration.test.ts` 9 tests: all pass on MariaDB 11.4.5; CI job `db-integration` runs them on MySQL 8 |
| Python `model-training/hf-space/test_auth.py` + `py_compile app.py` | 5 tests pass; app compiles |
| `pnpm build` | **Success** (Vite built; API/server/Netlify bundles written; PowerShell shows exit 1 only because Vite prints its chunk-size warning on stderr). `dist/public/index.html` favicon ? `/logo.svg` |
| Bundle secret scan (`secrets-and-render.test.ts`, after the final build) | 6/6 pass (only the Supabase anon key is in the bundle) |
| `pnpm audit --prod` | **0 critical � 0 high � 26 moderate � 9 low** (unchanged; moderate/low are transitive, no fix without breaking upgrades � listed in �3 of the audit report) |
| **Gitleaks v8.30.1**, full git history (101 commits) with `.gitleaks.toml` | **no leaks** (without the config: 1 finding � a fake `gsk_testkey_�` string in a unit test, now allow-listed by an exact pattern) |
| Live read-only checks (`scratch/liveChecks.ts`) | Supabase bucket `studentgpt-storage` ? **`public:false`** ?; SSRF guard with real DNS: `example.com` allowed; loopback, localhost, metadata IP, `[::1]`, decimal IP, `file://`, credentials URL blocked |
| Live read-only TiDB probe | strict TLS ?, TiDB v8.5.3-serverless, pessimistic txn mode, limiter SQL functions ?, migrations 0000�0005 applied / 0006 not, runtime user has admin grants ?? (details in `TIDB_TEST_DATABASE.md`) |
| Live smoke of the built server (`scratch/smoke2.cjs`) | database backend on MariaDB: 61st anonymous request ? **429** with `Retry-After`, exactly 60 counted; protected tRPC without token ? 401; with tables missing the server logs `rate_limit_backend_error � apply drizzle migration 0006` and `/api/health` stays 200 |

### The 7 formerly failing tests � all resolved without disabling a test or weakening a meaningful assertion

| Test | Root cause | Fix |
|---|---|---|
| `logoBranding.test.ts` | stale: expected a `/manus-storage/�png` logo removed when the vector logo shipped (and `/manus-storage` now requires auth, so it could not be used in `<img>`). Real bug found: favicon pointed to a non-existent `/favicon.png` | test expects the real asset `/logo.svg` in shell, login **and** `index.html`; favicon fixed; brand link got `aria-label="StudentGPT home"` (no visual change); the obsolete "Home</Link>" assertion became `href="/"` |
| `researchService.test.ts` | stale heading (`## Methodology and study approach`) after the research export redesign | asserts the current `## 6.0 Methodologies & Practical Applications`, `Research Methodologies` **and** the methodology item text (stronger) |
| `openrouter.fallback.test.ts` | depended on the developer's `.env` (vacuously passed without `OPENROUTER_API_KEY`) and on retry back-off | hermetic: own env, HF mocked down, first two models answer 429 with `Retry-After`, asserts 3 distinct models then success � it now always runs |
| `serpapi/supabase/youtube.secrets.test.ts` | call live providers with real keys that vitest did not load | `dotenv/config` + explicit opt-in `RUN_LIVE_CREDENTIAL_TESTS=1`; assertions unchanged |
| `flutlab-import.test.ts` | manual environment check (needs `FLUTLAB_IMPORT_CONFIRMED` and a server on :3000) | opt-in `RUN_FLUTLAB_IMPORT_CHECK=1`; assertions unchanged |

One earlier intentional change stays: `auth.logout.test.ts` asserts `sameSite: "lax"` (cookie hardening).

New tests in this pass: provider-quota enforcement (real DB + mocked-network integration), degraded-mode caps, cleanup time budget, strict AI JSON/schema validation, prompt-injection helpers and the "every LLM call carries the rule" integration, HF secret forwarding, test-database safety gate, statement budget.

---

*The sections below are the earlier reports, kept for history; where numbers differ, �0 is authoritative.*

## 1. Commands executed and results

| Command | Result |
|---|---|
| `pnpm exec tsc --noEmit` (`pnpm check`) | **Pass** — no errors (run after the final dependency changes) |
| `pnpm vitest run` (full suite) | **280 passed · 7 failed · 11 skipped** (see §2) |
| `pnpm vitest run server/security` (new security suite) | **268 passed · 0 failed · 9 skipped** (9 = gated integration tests) |
| `pnpm build` (`vite build` + 3 `esbuild` bundles) | **Success** (Vite: built, API/server/Netlify bundles written). *PowerShell reports exit code 1 because Vite writes its chunk-size warning to stderr; every step printed "Done".* |
| `pnpm audit --prod` | **0 critical · 0 high · 26 moderate · 9 low** (was 2 / 12 / 32 / 12). See `SECURITY_AUDIT_REPORT.md` §3 |
| Git-history secret scan (Google/Groq/OpenRouter/HF key patterns, JWTs, `mysql://user:pass@host`, `.env` files) | **0 hits** across all commits; no `.env`/key/keystore file was ever committed |
| Tracked-file + built-bundle secret scan (`secrets-and-render.test.ts`) | **Pass** — only the Supabase **anon** JWT (decoded `role=anon`) is in the bundle |
| Real-network SSRF check with the production requester (`scratch/liveChecks.ts`) | `https://example.com` allowed; `127.0.0.1`, `localhost`, `169.254.169.254`, `[::1]`, `2130706433`, `file://`, URL-with-credentials all **blocked** |
| Read-only Supabase bucket visibility check | `studentgpt-storage` → **`public: true`** (finding SEC-02; owner action required) |
| Strict-TLS DB connection test (`scratch/dbtls.ts`) | **Not completed** — `getaddrinfo EAI_AGAIN` for the TiDB host (local DNS). Config resolution verified (`rejectUnauthorized:true`, TLS ≥ 1.2); handshake still to be confirmed on staging |
| Gitleaks / CodeQL / Semgrep | **Not run locally** (not installed). Configured in `.github/workflows/security.yml` (Gitleaks + CodeQL); Semgrep not added (CodeQL `security-extended` covers static analysis) |

## 2. (superseded � resolved, see �0) The 7 failing tests

Baseline was obtained by running the same files in a clean checkout of `main` (`7d16807`) via `git worktree`:

| Test | On `main` (clean checkout) | On this branch | Explanation |
|---|---|---|---|
| `flutlab-import.test.ts` | fails | fails | pre-existing |
| `logoBranding.test.ts` | fails | fails | pre-existing (expects a `/manus-storage/...` logo path in client code) |
| `researchService.test.ts` ("## Methodology and study approach") | fails | fails | pre-existing (Markdown export wording) |
| `serpapi.secrets.test.ts`, `supabase.secrets.test.ts`, `youtube.secrets.test.ts` | fail | fail | need live provider credentials in the vitest environment; excluded from the new CI workflow |
| `openrouter.fallback.test.ts` | **passes** | fails *locally* | depends on the developer's local `.env` (extra Groq/Gemini keys change the candidate count). With `DOTENV_CONFIG_PATH=nonexistent.env` it **passes** on this branch; CI has no `.env`, so it passes there |

One existing test was **intentionally updated**: `auth.logout.test.ts` asserted `sameSite: "none"` for the legacy session cookie; it now asserts `"lax"` (hardened because the API uses Bearer tokens and does not need a cross-site cookie). No test was disabled or deleted.

## 3. New security tests (`server/security/`)

| File | Tests | Covers |
|---|---|---|
| `ssrf.test.ts` | 119 | blocked IPv4/IPv6 ranges, IPv4-mapped & alt encodings, loopback/metadata/private, bad protocols, credentials, redirects, DNS-rebinding simulation, oversize/mid-stream abort, content type, timeouts, no info leakage, no cookie/auth forwarding |
| `rateLimit.test.ts` | 25 | per-user isolation, burst vs long windows, 429 info, window reset, 50-way concurrency atomicity, concurrency slots, Redis-down fallback & fail-closed, hashed keys, env overrides, spoofed `X-Forwarded-For`, headers |
| `app.http.test.ts` | 18 | real Express app: headers, CORS allow/deny/`null`/preflight, 401 on every protected route, GET `/api/tts` 405, storage-proxy traversal, generic tRPC auth errors, 1 MB cap → 413, malformed JSON, 404 non-reflection, anonymous 429 |
| `core.test.ts` | 28 | production-safe error messages, log redaction, CORS allow-list logic, DB TLS config |
| `storage.test.ts` | 24 | key validation/traversal, ownership, private uploads (`upsert:false`), fail-closed in production, signed URLs only (never public), TTL clamping, object removal |
| `uploadValidation.test.ts` | 28 | magic bytes (exe/zip/html/svg/polyglot rejected), filename sanitising, image data URLs, base64 size guard, processing budget, limits |
| `static.test.ts` | 20 | only `me`/`logout` are public; every AI/external procedure rate-limited; no `rejectUnauthorized:false`, `getPublicUrl`, reflected CORS, dev identities, 50 MB limits; `dangerouslySetInnerHTML` allow-list; `vercel.json` ⇔ server CSP drift guard; Android cleartext/backup/exports; `.env.example` placeholders; CI doesn't expose the service-role key |
| `secrets-and-render.test.ts` | 6 | secret patterns in tracked files, built bundle JWT role check, KaTeX payloads (`\href{javascript:…}`, `\htmlClass`…) do not create live links/handlers, `safeExternalUrl` |
| `authz.integration.test.ts` | 9 (**skipped**) | two-user IDOR/BOLA matrix across subjects, courses, topics, plans, items, sessions, documents (download/move/delete/AI use), notes, sticky notes, chat, quizzes, flashcards, research briefs/sources/exports, storage keys; LLM mocked and must never run |

## 4. Not executed / still requires live verification

* **Cross-user integration tests** — need a dedicated MySQL/TiDB **test** database. Run: `TEST_DATABASE_URL=mysql://…/studentgpt_test pnpm vitest run server/security/authz.integration.test.ts` (refuses databases whose name lacks "test"). Until then, cross-user isolation is supported by code review (every query filters by `userId`) and the two IDOR fixes, **not** by an executed test.
* Strict-TLS handshake to the real database; Upstash Redis behaviour; CSP enforcement in real browsers/Android WebView; a logged-in end-to-end pass (registration, login/logout, password reset, dashboard, subjects, tutor, notes, revision, practice, flashcards, research, planner, upload/download, voice reader, Android) — only HTTP-level, unit-level and build checks were possible without credentials.
* Hugging Face custom model and provider fallbacks were not re-tested (code paths unchanged by this work).
* Android: no APK was built or tested; manifest/config changes are unverified on a device.
* Production: nothing was deployed or scanned.



## 5. Addendum — database-backed rate limiting (replaces the Upstash-first design)

Final runs after the change (branch `security/hardening`, nothing pushed or deployed):

| Command | Result |
|---|---|
| `tsc --noEmit` | **Pass** (no errors) |
| `pnpm build` | **Success** |
| Full suite, **CI-like** (no `TEST_DATABASE_URL`) | 293 passed · 7 failed (the same 7 pre-existing/env-dependent tests listed in §2) · 32 skipped (database-gated) |
| Full suite **with a local MariaDB 11.4.5** (`TEST_DATABASE_URL=mysql://root@127.0.0.1:3399/studentgpt_test`) | 323 passed · 7 failed (same 7) · 2 skipped |
| Security suite `server/security/*` with the database | **311 passed · 0 failed · 0 skipped** |

What the real database added to the evidence:

* `server/security/rateLimit.db.test.ts` (24 tests) applies all drizzle migrations `0000`–`0006` to MariaDB and proves: exactly 50 of 400 concurrent requests admitted across 4 independent connection pools; two-window all-or-nothing; token-cost budgets; atomic `add()`; concurrency slots (60 concurrent acquirers, max 2 → 2 winners; idempotent/token-scoped release; expired-lease reclaim); cleanup; provider-quota atomicity and cooldowns; fail-closed (expensive) / fail-open (cheap); no in-memory fallback; retention cleanup of `aiRequests`, `usageCounters`, `aiProviderQuota`.
* **The cross-user integration tests (`authz.integration.test.ts`) were executed for the first time** (they were skipped before for lack of a database). They found one real inconsistency, now fixed: `notes.deleteRevisionGuide` silently returned `{ success: true }` when the guide belonged to someone else (it deleted nothing — the query was already scoped by `userId` — but it never reported "not found"). It now verifies ownership first and throws; the test also asserts the victim's data is still intact. All 9 cross-user tests pass.
* Live smoke of the **built server** on the database backend: 75 anonymous requests → the 61st got **HTTP 429** with `Retry-After`, and `rateLimitCounters` held exactly one row (`ipUnauthenticated`, count **60**, 64-char hashed key) — i.e. denied requests did not consume quota. With the tables **not migrated** and auto-migrate off, anonymous (cheap) requests kept working and the server logged `rate_limit_backend_error … apply drizzle migration 0006 before deploying`; expensive policies fail closed (covered by the facade tests; they require a session, so they can't be hit anonymously over HTTP).
* `providerQuota.test.ts` (5 tests): `llm.ts` tracks usage, writes a shared cooldown on 429 and fails over immediately on a long `Retry-After`, cooling providers are tried last (never dropped), a failing database never breaks an AI answer, token usage is charged to the calling user's daily budget.

**Still not verified:** the limiter on **TiDB** (all of the above ran on MariaDB 11.4.5, a MySQL-compatible server) — run `server/security/rateLimit.db.test.ts` against a throw-away TiDB *test* database before production (see `RATE_LIMITING_DESIGN.md` §3).
