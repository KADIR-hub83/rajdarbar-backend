# Testing Report — backend

Environment: Node 22, PostgreSQL 16, Redis 7, Linux sandbox. Date: 2026-11-09.
Command: `npm test` → **47 tests, 47 passed, 0 failed** (also passing with `REDIS_URL` set). `tsc` typecheck and production build (`npm run build`) pass.
The suite starts the real Express app on a random port and calls it over HTTP against a real PostgreSQL database (schema recreated each run). Nothing is mocked except message delivery (codes are captured in an in-memory outbox when `NODE_ENV=test`).

## Verified
| Area | What is checked |
|---|---|
| Auth | signup validation, duplicate rejection (case-insensitive), OTP verify (wrong code rejected), login by email and by mobile, bcrypt hashes stored, unverified accounts can't log in, signup bonus granted exactly once |
| Tokens | refresh rotation; reuse of an old refresh token revokes the session; logout-all kills other devices instantly; suspended/blocked users lose access immediately |
| Password reset | no account enumeration, single-use reset token, all sessions revoked, old password stops working |
| Lockout | 5 failed logins lock user and admin accounts (429) |
| Profile/settings | profile edit, username change + uniqueness, theme/notification/privacy preferences (deep-merged, validated), email change via OTP to the new address, change-password signs out other devices, login history, XSS-style input rejected, self-delete requires password |
| Games | RBAC on create, config validation, draft hidden from users, activation opens a round with a commitment, seed hidden until settlement |
| Predictions | choice/stake validation, per-round limit, stake deducted atomically, **5 concurrent requests can never overdraw a balance (exactly 3 of 5 succeed with 100 points / 30 stakes)** |
| Settlement | result equals the documented derivation from the seed; `sha256(seed)` equals the published commitment; settle is idempotent; winners paid via ledger; scheduler auto-settles due rounds and opens the next; cancel refunds stakes |
| Ledger | balances equal the sum of ledger rows for every user; UPDATE/DELETE on ledger, prediction results and audit logs are rejected by the database |
| Coupons | auto + custom codes, duplicate/invalid rejected, per-user limit, max redemptions, pause, expiry, expired filter, redemption history |
| Admin users | list/search/sort/paginate, SQL-injection-style search is harmless, profile shows real usage/login/points data and no secrets, award/deduct need a reason and cannot overdraw, suspend/block/reactivate flows with state-machine checks, admin reset sends code to the user only, edit/delete with reason, deleted users anonymised while ledger kept |
| RBAC | analyst/support/admin restrictions, only Super Admin manages admins/roles, can't act on self, last Super Admin protected, forced password change for new admins, role permission edits validated, Super Admin role immutable |
| Analytics | overview figures equal direct SQL counts; every chart series is zero-filled and sums to database totals; presets, custom range, bad range/timezone rejected |
| Reports | all 7 report types return JSON, CSV, XLSX (valid zip) and PDF (valid `%PDF-`) from real rows; search/status filters; user export; permission enforced; exports are audit-logged; CSV formula-injection neutralised |
| Realtime | unauthenticated WebSocket closed; authenticated admin receives `user.registered` push |
| Settings | validation, unknown keys rejected, maintenance mode blocks app but not admin |
| Ops (manual) | compiled `dist/` boots, migrates, `admin:create:prod` works, `/health`, authenticated analytics + PDF over HTTP, Redis cache key written, `backup.sh` produces a dump |

## NOT verified (be aware before going live)
* **Docker image build and `docker compose up`** — no Docker in the test sandbox; files were written but never executed.
* **Real SMTP and Twilio delivery** — implemented, never exercised (no credentials / network). Test with your providers before launch.
* **Prisma** — the spec recommended Prisma, but its engine download is blocked in the build sandbox so it could not be run or tested. The backend uses `pg` with SQL migrations instead (same PostgreSQL schema and constraints).
* **Load/performance testing**, penetration testing, and a restore drill of a production backup.
* **Admin panel and mobile app** have their own checks (below) but were not exercised in a real browser or on a real device — the build sandbox has neither.
* Approximate login location needs Cloudflare's `CF-IPCountry` header (no GeoIP database is bundled).
* Rate limiting is per-process memory; add proxy-level limits when running multiple replicas.
* No two-factor authentication for admins yet.
* `npm audit --omit=dev` reported 2 moderate-severity advisories in transitive dependencies at packaging time; review with `npm audit` and update before release.

## Client integration checks (run against this backend)
| Project | Check | Result |
|---|---|---|
| admin-panel | `tsc` + `vite build` | pass |
| admin-panel | `npm run smoke` — the panel's real API client calls every list/read used by the pages and performs every admin action (create/edit/activate/pause/disable/delete game, categories, coupons, notifications, tickets, users: edit/suspend/block/award/deduct/delete, roles & admins, settings, token refresh) | 89/89 |
| admin-panel | `npm run render` — the real `<App/>` mounted in jsdom, all 16 routes visited with real data | 16/16 routes, 16 sidebar entries, no React errors |
| frontend | `tsc --noEmit` (strict) | pass |
| frontend | `expo export` Android (Hermes) and web (24 routes statically rendered) | pass |
| frontend | `npm run smoke` — the app's API client runs signup → OTP → predict → settle → points → coupon → support → settings → contact change → refresh rotation → password change → logout-all → reset → delete | 89/89 |

Bugs found by these client checks and fixed in the backend: category could not be deleted after its only game was soft-deleted; `POST /games/:id/predict` lacked `prediction_code`.
**Not tested:** real browsers (layout/visual QA, responsive breakpoints, print preview, PDF viewer), real devices/emulators, push notifications (not implemented), accessibility audit.
