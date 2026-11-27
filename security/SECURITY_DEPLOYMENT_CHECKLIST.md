# StudentGPT — Secure Deployment Checklist

**Do not deploy straight to production.** All changes live on branch `security/hardening` (not pushed, not deployed). Nothing in this work rotated credentials, rewrote history, changed bucket visibility, or deleted data.

## 0. Credentials needing attention

| Item | Action |
|---|---|
| Git history scan (Google/Groq/OpenRouter/HF key patterns, JWTs, DB URLs with passwords, `.env` files) | **Nothing found** in any commit (pattern scan, not a guarantee). No rotation required for history. Run the Gitleaks job in CI for a second opinion. |
| Tracked files + built bundle | Only the **Supabase anon key** (role `anon`, public by design) is embedded in the frontend bundle. No service-role key found. |
| `.env` on the developer laptop | Contains live provider keys (Groq, Gemini, OpenRouter, SerpAPI, Supabase service-role, DB URL). They were *used* during testing on this machine and printed nowhere, but **rotate them if the laptop or its backups/screen-shares may be exposed**, and always when a collaborator/agent has had access to the machine. |
| `VITE_FRONTEND_FORGE_API_KEY` | Public by design (browser). Keep it a restricted, non-privileged key or empty. |

## 1. Required configuration (before staging)

1. **Vercel env vars** (Production *and* Preview): everything in `.env.example`, especially `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, optionally `ALLOWED_ORIGINS`.
2. **Rate-limit tables (required, BEFORE deploying the code):** apply `drizzle/0006_dazzling_tenebrous.sql` with a privileged user (`pnpm db:push`). It creates `rateLimitCounters`, `rateLimitSlots`, `aiProviderQuota` (additive, no existing data touched). Set `CRON_SECRET` (≥ 16 chars) for the daily cleanup. Redis is optional (`RATE_LIMIT_BACKEND=redis`).
3. **Database**: no schema migration is required by this change. Use a least-privilege DB user (SELECT/INSERT/UPDATE/DELETE on the app schema only; no DDL, no `GRANT`/`FILE`). Run `drizzle-kit` migrations with a separate, privileged user only from CI/local.
4. **Supabase**: private bucket (below), RLS review, Auth settings (email confirmation, redirect URL allow-list, leaked-password protection).
5. **GitHub**: protect `main`, require the *Security* workflow, enable Dependabot, secret scanning and push protection.

## 2. Safe migration of the storage bucket to private (existing data preserved)

Why now: at audit time the live bucket `studentgpt-storage` was **public** — anyone holding an object URL could read a student's PDF without authentication.

Compatibility: the new code never uses public URLs. It stores only `storageKey` in MySQL and mints a fresh 60-second signed URL per request, which works for private buckets. Old code used `getPublicUrl()` and would break against a private bucket — so **deploy the new code first, then make the bucket private**.

Procedure:
1. Deploy the hardened code to **staging** (separate Supabase project/bucket if possible) and confirm: upload a PDF, "View" it, delete it, export a research paper.
2. Deploy to production.
3. In Supabase Dashboard → Storage → `studentgpt-storage` → *Edit bucket* → turn **Public bucket OFF** (or run `update storage.buckets set public = false where id = 'studentgpt-storage';`). Existing objects are untouched; no copy/move needed because keys do not change.
4. Verify: take a previously issued public object URL (`…/storage/v1/object/public/studentgpt-storage/<key>`) — it must now return 400/404, and "View document" in the app must still work through a signed URL.
5. Rollback: flip the bucket back to public and redeploy the previous commit (not recommended — it re-exposes files).

Objects created before this change may sit under keys that don't match the new `private/student-documents/<id>/…` or `users/<id>/…` prefixes — all current writes use those prefixes (verified in code), so existing keys are compatible.

## 3. Staging verification (live checks that could not be run during development)

- [ ] Strict-TLS database connection on staging (`DATABASE_URL` against the real TiDB host; development network blocked DNS, so this was **not** verified live). If the provider uses a private CA, set `DB_SSL_CA`.
- [ ] Rate limiter on the real database: run `server/security/rateLimit.db.test.ts` against a throw-away TiDB **test** database (`TEST_DATABASE_URL=…/studentgpt_ratelimit_test`; it drops every table in it); then on staging trigger a 429 on `aiChat` (11 requests in a minute) from two browsers/regions, confirm the daily cleanup route works (`curl -H "Authorization: Bearer $CRON_SECRET" https://<staging>/api/maintenance/cleanup`), and confirm that with the tables missing an AI request answers 503 (not an unlimited success).
- [ ] Login, logout, password reset, email confirmation, Android login.
- [ ] Upload a normal PDF and a scanned/image PDF; confirm text extraction and Vision OCR still work; upload an `.exe` renamed `.pdf` → rejected (415).
- [ ] Cross-user checks with two real accounts (also run `server/security/authz.integration.test.ts` against a **test** database: `TEST_DATABASE_URL=… pnpm vitest run server/security/authz.integration.test.ts`; it refuses databases whose name lacks "test").
- [ ] Voice Reader: browser voice and the cloud-audio path (Android APK) both play; Professor Lecture and Read Verbatim modes.
- [ ] Document "View", research export download, Notes/Revision/Quiz/Flashcards/Research generation, Study Chat, Study Planner.
- [ ] Browser console on every main page for **CSP report-only violations**; fix the policy, then switch `Content-Security-Policy-Report-Only` to `Content-Security-Policy`.
- [ ] Android: sideload a new debug/release build against staging; confirm HTTPS-only works and there are no blocked requests. **Do not publish a new APK until this passes.**

## 4. Production rollout

1. Merge `security/hardening` via pull request once the **Security** workflow is green.
2. Deploy with `vercel --prod` (or merge) during a quiet period.
3. Immediately: smoke-test login, upload, view, chat; watch Vercel logs for `"level":"security"` events and 429/503 rates.
4. Then flip the bucket private (§2), then enforce CSP after a clean report-only period.

## 5. Rollback

* Code: `vercel rollback` to the previous deployment or revert the merge commit; no data migration to undo.
* If rate limits block real users: raise `RATE_LIMIT_*` variables (no redeploy of code needed beyond env refresh) — never disable limiting on AI endpoints.
* If the DB refuses the TLS handshake: fix certificate trust (`DB_SSL_CA`) — do not disable verification.

## 6. Existing data preservation

No destructive operations were performed or are required: no table changes, no object deletions, no bucket changes. Only newly deleted documents also remove their storage object (user-initiated delete).

