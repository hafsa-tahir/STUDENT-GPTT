# StudentGPT — Security Test Report

Environment: Windows, Node 24, pnpm 10.4.1, vitest 2.1.9, branch `security/hardening` (base `7d16807`). No production systems were attacked or load-tested.

## 1. Commands executed and results

| Command | Result |
|---|---|
| `pnpm exec tsc --noEmit` (`pnpm check`) | **Pass** — no errors (run after the final dependency changes) |
| `pnpm vitest run` (full suite) | **280 passed · 7 failed · 11 skipped** (see §2) |
| `pnpm vitest run server/security` (new security suite) | **268 passed · 0 failed · 9 skipped** (9 = gated integration tests) |
| `pnpm build` (`vite build` + 3 `esbuild` bundles) | **Success** (Vite: built, API/server/Netlify bundles written). *PowerShell reports exit code 1 because Vite writes its chunk-size warning to stderr; every step printed "Done".* |
| `pnpm audit --prod` | **0 critical · 0 high · 26 moderate · 9 low** (was 2 / 12 / 32 / 12). See `SECURITY_AUDIT_REPORT.md` §3 |
| Git-history secret scan (Google/Groq/OpenRouter/HF key patterns, JWTs, `mysql://user:pass@`, `.env` files) | **0 hits** across all commits; no `.env`/key/keystore file was ever committed |
| Tracked-file + built-bundle secret scan (`secrets-and-render.test.ts`) | **Pass** — only the Supabase **anon** JWT (decoded `role=anon`) is in the bundle |
| Real-network SSRF check with the production requester (`scratch/liveChecks.ts`) | `https://example.com` allowed; `127.0.0.1`, `localhost`, `169.254.169.254`, `[::1]`, `2130706433`, `file://`, URL-with-credentials all **blocked** |
| Read-only Supabase bucket visibility check | `studentgpt-storage` → **`public: true`** (finding SEC-02; owner action required) |
| Strict-TLS DB connection test (`scratch/dbtls.ts`) | **Not completed** — `getaddrinfo EAI_AGAIN` for the TiDB host (local DNS). Config resolution verified (`rejectUnauthorized:true`, TLS ≥ 1.2); handshake still to be confirmed on staging |
| Gitleaks / CodeQL / Semgrep | **Not run locally** (not installed). Configured in `.github/workflows/security.yml` (Gitleaks + CodeQL); Semgrep not added (CodeQL `security-extended` covers static analysis) |

## 2. The 7 failing tests (none caused by the security work)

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
