# Installation Guide — all three projects

Order matters: **database → backend → admin panel → mobile app**.

| Step | Project | Commands (details in each README) |
|---|---|---|
| 1 | PostgreSQL 14+ | `CREATE ROLE app LOGIN PASSWORD '…'; CREATE DATABASE gamedb OWNER app;` |
| 2 | `backend` | `npm install` · copy `.env.example` → `.env` (set `DATABASE_URL`, two JWT secrets, `OTP_PROVIDER=console` for development) · `npm run migrate` · `ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='long-pass-123' npm run admin:create` · `npm run dev` (port 4000) |
| 3 | `admin-panel` | `npm install` · `npm run dev` → http://localhost:5173 → sign in with the admin you created |
| 4 | `frontend` (mobile) | `npm install` · set `EXPO_PUBLIC_API_URL` · `npm start` |

**First run checklist**
1. In the admin panel create a *Category*, then a *Game* (Games → Create game) and press **Activate** — a round opens immediately and the app shows it.
2. Sign up in the mobile app. In development the 6-digit code is printed in the backend console. Production needs SMTP/Twilio (see `DEPLOYMENT.md`).
3. The signup bonus (default 100 virtual points) is configurable in *General Settings*.
4. Create coupons under *Coupon Management*; players redeem them in the app's Points tab.

Production deployment: see `DEPLOYMENT.md` (Docker Compose for backend + Postgres + Redis + daily backups; nginx config in the admin panel for same-origin hosting; EAS for the mobile app).
