# Points Platform — Backend

Node.js + TypeScript + Express 5 + PostgreSQL (+ optional Redis, WebSocket). Free-to-play entertainment platform using **non-redeemable virtual points only**.

* `src/` — app (routes → services → SQL), `migrations/` — schema, `scripts/` — migrate / create-admin / backup, `test/` — end-to-end suite
* Docs: [`docs/API.md`](docs/API.md) · [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) · [`docs/TESTING.md`](docs/TESTING.md)
* Run tests: `DATABASE_URL=postgresql://app:app@localhost:5432/gamedb_test npm test` (**drops and recreates the `public` schema of that database** — use a throwaway DB)

Design notes: all balance changes go through one function (`applyPoints`) that locks the account row and appends to an immutable ledger; round results come from a published commit-reveal seed so administrators cannot pick outcomes; every admin action is written to an append-only audit log; tokens are bearer JWTs (access) + rotating opaque refresh tokens, so CSRF does not apply.
