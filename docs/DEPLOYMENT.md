# Setup, Database, Environment & Deployment

## 1. Local installation
Requirements: Node 20+ (22 recommended), PostgreSQL 14+ (16 recommended), optional Redis.
```bash
npm install
cp .env.example .env        # then edit (see §3). For local dev use OTP_PROVIDER=console and NODE_ENV=development
npm run migrate             # creates all tables + seeds roles/permissions/default settings
ADMIN_EMAIL=you@example.com ADMIN_NAME="Your Name" ADMIN_PASSWORD='a-long-pass-123' npm run admin:create
npm run dev                 # http://localhost:4000  (GET /health)
```

## 2. Database setup
```sql
CREATE ROLE app LOGIN PASSWORD 'strong-password';
CREATE DATABASE gamedb OWNER app;
```
`DATABASE_URL=postgresql://app:strong-password@host:5432/gamedb` (append `?sslmode=require` for managed databases).
Migrations are plain SQL in `migrations/` and run in order at server start (and via `npm run migrate`); applied files are tracked in `schema_migrations` and guarded by an advisory lock, so several replicas can start together. Add new changes as `002_*.sql`; never edit an applied file.
Integrity rules enforced **in the database**: non-negative balances, signed ledger amounts per kind, admin adjustments require admin + reason, and `virtual_points_ledger`, `prediction_results` and `admin_activity_logs` reject UPDATE/DELETE (append-only triggers).

## 3. Environment variables
See `.env.example` (every variable is documented there). Required: `DATABASE_URL`, `JWT_USER_SECRET`, `JWT_ADMIN_SECRET`. The server refuses to start if they are missing/short, or if `OTP_PROVIDER=console` in production.

External services (nothing is faked — if unconfigured, the endpoint returns 503 `EMAIL_NOT_CONFIGURED` / `SMS_NOT_CONFIGURED`):
* **Email OTP:** any SMTP provider → `SMTP_URL`, `MAIL_FROM`.
* **SMS OTP:** Twilio → `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`. (For India, DLT template registration is required by carriers; the message text is built in `src/services/otp.ts`.)
* **Approximate location:** if the user has consented (`privacy.location_consent`), the country from the `CF-IPCountry` header (set by Cloudflare) is stored with each login. Without that header nothing is stored. No GeoIP database is bundled.

## 4. First admin
`npm run admin:create` (see §1) creates/resets a Super Admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD` (≥10 chars, letter + digit). No default account exists. In production: `npm run admin:create:prod`.

## 5. Production deployment
**Docker (recommended)**
```bash
cp .env.example .env    # fill secrets, set POSTGRES_PASSWORD, OTP providers
docker compose up -d --build
docker compose exec api node dist/scripts/create-admin.js   # with ADMIN_EMAIL/ADMIN_PASSWORD env set (-e)
```
Compose runs Postgres, Redis, the API and a daily `pg_dump` backup container (14 dumps kept in `./backups`).
Put a TLS-terminating reverse proxy (Nginx/Caddy/Cloud LB) in front, forward WebSocket upgrades on `/ws`, and set `TRUST_PROXY=1`.
**Without Docker:** `npm ci && npm run build && npm run migrate:prod && npm start` under systemd/PM2.
**Scaling:** the API is stateless. Rate limiting uses per-instance memory; behind several replicas also rate-limit at the proxy. The scheduler is safe on multiple instances (row locks + unique open-round index).
**Backups:** `scripts/backup.sh`. Restore: `gunzip -c file.sql.gz | psql -h HOST -U USER DB`. Test restores regularly.
**Security checklist:** HTTPS only · strong unique JWT secrets · `CORS_ORIGINS` limited to the admin panel origin · DB not publicly reachable · rotate secrets by deploying new ones (all sessions end) · review `admin_activity_logs`.


## Phone OTP sender number

Set `OTP_SENDER_NUMBER` in `.env` (E.164, e.g. `+917760172353`) and restart the API to change it. With `OTP_PROVIDER=live` also set `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`. The sender number must be registered with the delivery provider (Twilio SMS-capable number or sender ID, and a WhatsApp sender for WhatsApp); a number that is only a normal SIM/WhatsApp app cannot be used as a sender. For production WhatsApp, create an approved *authentication* template and put its Content SID in `TWILIO_WHATSAPP_CONTENT_SID`. In India, carriers also require DLT registration for SMS. `OTP_ALLOWED_COUNTRY_CODES` (default `+91`) limits which countries can request codes.
