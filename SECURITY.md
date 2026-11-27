# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

* Report privately through GitHub: **Security → Report a vulnerability** on https://github.com/hafsa-tahir/STUDENT-GPTT (private vulnerability reporting), or email the maintainer listed on the GitHub profile.
* Include: affected URL/endpoint, steps to reproduce, impact, and any proof of concept. Do not access, modify or delete other users' data; use your own test account.
* You will get an acknowledgement within 5 business days. Fixes for critical issues are prioritised; please allow reasonable time before public disclosure.

## Scope

In scope: https://student-gptt.vercel.app, the API under `/api/*`, the Android app (`com.studentgpt.app`), and this repository. Out of scope: denial-of-service/volumetric testing, social engineering, third-party services (Supabase, Vercel, Hugging Face, Groq, Google, OpenRouter) — report those to the vendor.

## Security maintenance

* **Security workflow** (`.github/workflows/security.yml`) runs on every pull request and push to `main`/`security/**`, plus weekly: type check, tests (including the security regression suite in `server/security/`), production build, bundle secret scan, `pnpm audit --prod`, Gitleaks and CodeQL.
* Enable GitHub **Dependabot alerts/updates**, **secret scanning** and **push protection**.
* Rotate any credential that may have been exposed immediately (see `security/SECURITY_DEPLOYMENT_CHECKLIST.md`). Never commit `.env` files.
* Re-run the cross-user integration tests (`server/security/authz.integration.test.ts`, needs `TEST_DATABASE_URL`) whenever a new endpoint or table is added. Every new tRPC procedure must use `protectedProcedure`, or `limitedProcedure(...)` if it calls an AI/external service, and must scope every query by `ctx.user.id`.
* Documentation: `security/SECURITY_AUDIT_REPORT.md`, `security/SECURITY_CONFIGURATION.md`, `security/SECURITY_TEST_REPORT.md`, `security/SECURITY_DEPLOYMENT_CHECKLIST.md`.

## Security documentation

* [Audit report](security/SECURITY_AUDIT_REPORT.md) � [Test report](security/SECURITY_TEST_REPORT.md) � [Configuration](security/SECURITY_CONFIGURATION.md) � [Deployment checklist](security/SECURITY_DEPLOYMENT_CHECKLIST.md)
* [Database-backed rate limiting](security/RATE_LIMITING_DESIGN.md) � [TiDB verification](security/TIDB_TEST_DATABASE.md)
