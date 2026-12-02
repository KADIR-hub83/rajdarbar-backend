# API Reference

Base URL: `/api/v1`. JSON in/out. Authenticated calls send `Authorization: Bearer <accessToken>`.
Errors: `{ "error": { "code": "SOME_CODE", "message": "...", "details"?: [...] } }` (400 validation, 401 auth, 403 permission, 404, 409 conflict, 429 rate/lockout, 503 maintenance).
Lists return `{ items, page, pageSize, total, totalPages }` (`?page=1&pageSize=20`, max 100).
Dates are ISO-8601 UTC. Analytics accept `range=today|yesterday|7d|30d|custom` (+`from`,`to` as `YYYY-MM-DD`) and `tz` (IANA).

## Points definitions (used consistently everywhere)
| Term | Meaning |
|---|---|
| Issued | Granted by the platform: `signup_bonus`, `promo`, `coupon`, `admin_award` |
| Used | Stakes placed on predictions (`game_stake`) |
| Awarded | Game winnings paid out (`game_win`) |
| Received (per user) | Sum of every credit to the user (grants + winnings + refunds) |

Points are free, non-redeemable, non-transferable. There is no endpoint to buy, transfer or withdraw points.

## Fairness (commit-reveal)
Each round publishes `commitment = sha256(seed)` when it opens. On settlement the seed is revealed and
`result = number_min + (BigInt("0x"+sha256(seed+":result")) mod (number_max-number_min+1))`.
Admins cannot choose or change a result; they can only settle early or cancel (stakes refunded).

## User app
| Method & path | Purpose |
|---|---|
| POST `/auth/signup` `{username,email?,mobile?,password,fullName?}` | Create account; sends OTP to each contact |
| POST `/auth/verify-otp` `{identifier,code,purpose?}` | `verify_signup` → returns tokens. `reset_password` → returns `resetToken` |
| POST `/auth/resend-otp` `{identifier,purpose?}` | Re-send code (60 s cooldown, 5/hour per contact) |
| POST `/auth/login` `{identifier,password,deviceInfo?}` | Email or mobile + password |
| POST `/auth/refresh` `{refreshToken}` | Rotates the refresh token. Reusing an old one revokes the session |
| POST `/auth/logout`, `/auth/logout-all` | This device / every device |
| POST `/auth/forgot-password` `{identifier}` | Always 200; code sent only if a verified contact matches |
| POST `/auth/reset-password` `{resetToken,newPassword}` | Single-use; signs out all devices |
| GET/PATCH `/me`; PATCH `/me/username`; POST `/me/change-password` | Profile |
| POST `/me/contact/request` `{type,value}` → `/me/contact/confirm` `{type,value,code}` | Change email / mobile (OTP to the new value) |
| GET/PATCH `/me/preferences` | `theme`(light/dark/system), `language`, `notifications.*`, `privacy.location_consent` |
| GET `/me/login-history`, `/me/sessions`; DELETE `/me/sessions/:id` | Devices |
| POST `/me/heartbeat` `{seconds}` | App usage time (1–120 s per call) |
| DELETE `/me` `{password}` | Delete (anonymise) account |
| GET `/home` | Dashboard aggregate |
| GET `/points`, `/points/ledger?kind=` | Balance, totals, history |
| GET `/games`, `/games/:id` | Active games, rules, open round + commitment, past rounds with revealed seeds |
| POST `/games/:id/predict` `{type:'exact'\|'parity',choice,points}` | Place a prediction (stake deducted atomically) |
| GET `/predictions?status=&gameId=`, `/predictions/:id` | History (`prediction_code` = `PRD-00000123`) |
| POST `/coupons/redeem` `{code}` | Redeem for virtual points |
| GET `/notifications`; POST `/notifications/:id/read`, `/notifications/read-all` | |
| POST/GET `/support/tickets`, GET `/support/tickets/:id`, POST `/support/tickets/:id/messages` | |
| GET `/public/config` | (no auth) app name, maintenance flag |

## Admin (`/admin/...`) — permission in brackets
**Auth:** POST `/auth/login {email,password}`, `/auth/refresh`; (auth) GET/PATCH `/auth/me`, POST `/auth/change-password`, `/auth/logout`, `/auth/logout-all`, GET `/auth/login-history`. New admins must change password first (`PASSWORD_CHANGE_REQUIRED`).

**Analytics** [analytics.read]: GET `/analytics/overview`, `/analytics/today` (hourly data for the two sliding cards), `/analytics/charts?range=…` (registrations, growth, weekly/monthly active, daily predictions, game activity, points issued/used).

**Users:** GET `/users?search=&status=&sort=&dir=&page=` [users.read]; GET `/users/export?format=csv|xlsx|pdf`; GET `/users/:id` (full profile); PATCH `/users/:id` [users.write, reason]; POST `/users/:id/status {action: suspend|reactivate|block|unblock, reason}` [users.status]; DELETE `/users/:id {reason}` [users.delete]; POST `/users/:id/reset-password` (sends code to the user) ; POST `/users/:id/points {type: award|deduct, amount, reason}` [points.adjust]; GET `/users/:id/ledger|predictions|logins|activity`.

**Games** [games.read/write]: `/games/categories` CRUD; `/games` list/create, GET/PATCH/DELETE `/games/:id`, POST `/games/:id/status {action: activate|pause|disable}`, GET `/games/:id/rounds`. Game `config`: `number_min,number_max,stake_min,stake_max,exact_multiplier,parity_multiplier,round_minutes,max_predictions_per_round,window_start,window_end`.

**Predictions** [predictions.read/manage]: GET `/predictions`, GET `/predictions/:id`; POST `/rounds/:id/settle`, POST `/rounds/:id/cancel {reason}`.

**Points** [points.read/adjust]: GET `/points/summary`, `/points/ledger`, POST `/points/adjust`.

**Coupons** [coupons.read/write]: GET/POST `/coupons` (omit `code` to auto-generate), PATCH/DELETE `/coupons/:id`, POST `/coupons/:id/status {action: pause|activate}`, GET `/coupons/redemptions?couponId=`. `?status=active|paused|expired`.

**Reports** [reports.read]: GET `/reports/:type?range=…&search=&status=&format=json|csv|xlsx|pdf` — types `registrations, active-users, game-activity, predictions, points, coupons, admin-activity`.

**Others:** notifications [notifications.write] `/notifications`; tickets `/tickets` [tickets.read/write]; logs `/logs` [logs.read]; admins `/admins`, `/admins/:id`, `/admins/:id/status`, `/admins/:id/logins|activity` [admins.read/write]; roles `/roles`, PUT `/roles/:id/permissions` [roles.write]; settings GET/PUT `/settings` [settings.read/write].

## Realtime
`ws(s)://host/ws` → send `{"type":"auth","token":"<admin accessToken>"}` within 5 s → `{"type":"ready"}`. Afterwards `{"type":"activity","events":["user.registered","prediction",...]}` (coalesced to ≤2/s). Refetch the relevant dashboard data on each message.

## Permission matrix (default roles)
Permissions: users.read/write/status/delete, points.read/adjust, games.read/write, predictions.read/manage, coupons.read/write, reports.read, analytics.read, notifications.write, tickets.read/write, logs.read, admins.read/write, roles.write, settings.read/write.
Super Admin = all (`*`). Admin = all except admins.write, roles.write, settings.write. Manager = games, predictions, coupons, notifications, reports, analytics, read users/points. Support Agent = read users/points, tickets. Analyst = read-only analytics, reports, users, points, predictions, games, coupons. Super Admin can edit any other role's permissions or create custom roles.


## Phone OTP (SMS / WhatsApp) — `/api/v1/otp`

Standalone, no login needed. OTP goes out from the number in `OTP_SENDER_NUMBER`.

| Endpoint | Notes |
|---|---|
| POST `/otp/send` `{phone, channel?}` | `channel`: `sms`, `whatsapp` or `auto` (default; WhatsApp first, SMS fallback). Phone can be `9876543210` or `+919876543210`. Returns `{ok, phone (masked), channel, expiresInMinutes, resendAfterSeconds}`. 60 s cooldown, 5 per hour per number. |
| POST `/otp/verify` `{phone, code}` | 6-digit code, single use, max 5 attempts. Returns `{ok:true, verified:true, phone}`. Wrong/expired → `400 OTP_INVALID`. |
