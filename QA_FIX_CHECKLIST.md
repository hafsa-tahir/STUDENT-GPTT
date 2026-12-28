# StudentGPT live QA remediation checklist
Baseline: upstream main cf548b67584a1d83a771cc695d7efb2a91c48996 (2026-12-28).
**Status: local source changes; no upstream push; no production deployment or database mutation.**
A checked item denotes a source change, not a claim of live validation.

## P0 — correctness, data integrity and security
- [x] Reject raw PDF internals/metadata, binary streams and synthetic placeholder text; unreadable extraction fails instead of becoming a ready document.
- [x] Preserve original PDF/image bytes and correct MIME; use bundled PDF worker and bounded extraction. Vercel-safe 2.4 MiB original/4 MiB JSON caps. Larger files need direct-to-storage upload; scans exceeding four pages must be split. Existing damaged placeholder files require re-upload.
- [x] Notes/Revision and Practice: explicit document selection, general topic prompts when unattached, exact indexed page ranges, no silent broadening when a requested section is absent, owner-scoped sources, and source-safe revision regeneration.
- [x] Document Q&A: remove ownership-bypassing chunk fallback; reject unreadable legacy text; do not pretend the first chunk is a matching citation.
- [x] Quiz/flashcards: validate schema before accepting a provider; require the complete distinct requested question count or eight valid cards; atomically save generated items; preserve previously stored flashcards. New deck is shown separately, with access to all saved cards.
- [x] AI provider path: remove fabricated fallback answers, scope cache to authenticated account and complete request, retry alternate candidates on invalid structured output, bound per-call provider attempts.
- [x] HF helper rejects missing secret; application skips HF without configured secret. OCR uses bounded provider attempts and conservative per-user/provider token accounting.
- [ ] Verify HF Space separately deployed with shared secret, and actual provider quotas, models, OCR accuracy/coverage. Large/mixed scan OCR and full long-document generation need an asynchronous processing design; current source cannot promise complete coverage for arbitrary PDFs.

## P1 — truthfulness and usability
- [x] Research labeling: AI-assisted guide, suggested videos, community discussions as non-scholarly evidence; remove unverified AI-attributed quotations and unsupported verification claims; differentiate loading/empty/error.
- [x] Dashboard: real progress, no fake demo tasks or folders; audio action opens the appropriate studio instead of claiming to play; dashboard database failures show retry.
- [x] Chat: pending state from conversation creation through send, explicit accessible Send label, duplicate-send lock; avoid synthetic messages and keep switching disabled during send.
- [x] Practice: explicit source state, real page-selection guards, new-deck view, preserve previous cards, reset result and error state.
- [x] Subject hub, research and saved-note lists: loading and error distinct from empty; avoid presenting zero counters before data is known.
- [x] Login mode changes clear stale confirmation/error/password state. AI loading displays honest indeterminate status.
- [ ] Research: build genuine source retrieval/inline citations with primary or scholarly sources; content still requires verification. Full accessibility review and mobile regression needed.

## P2 — verification / production follow-up
- [x] Added document integrity, page scope, provider structured output and cross-user cache regression cases; updated HF fail-closed tests.
- [ ] Confirm final clean frozen-lockfile CI typecheck/unit/build and real SQL integration tests using a full checkout; locally installed dependency tree came from pnpm 11 and original lockfile was restored.
- [ ] Live smoke tests of new PDF/image uploads, OCR, quiz/flashcards, all eight tutor modes, revision/Q&A, research export and mobile layouts after preview/deployment.
- [ ] Validate live provider keys and quotas, TiDB least privilege/schema, Supabase storage/auth, CSP enforcement, production secrets, monitoring, time-zone/session logic and 5–6k requests/day load capacity. No production database changes without a reviewed migration and backup plan.
- [ ] Publish to a review branch and verify CI/Vercel preview, then merge main and verify production. Current GitHub connection has pull but not push permissions; browser is signed in as a different account.

## Local verification (2026-12-28)
- TypeScript `tsc --noEmit`: PASS, zero errors on final source.
- Sequential Vitest run (excluding credential-only suites): 360 passed, 0 failed, 39 skipped; 24 test files passed and 3 skipped.
- HF authentication Python suite: 5 passed.
- Initial production build: PASS (frontend and both server bundles); bundle-size warning remains.
- Git diff whitespace/syntax checks: PASS; patch can be reverse-applied on the edited checkout.
- Full locked CI and live-provider/DB testing are still required before a production merge.
