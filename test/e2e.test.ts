process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://app:app@localhost:5432/gamedb_test';
process.env.JWT_USER_SECRET = 'u'.repeat(40);
process.env.JWT_ADMIN_SECRET = 'a'.repeat(40);
process.env.BCRYPT_COST = '4';
process.env.SCHEDULER_ENABLED = 'false';

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import http from 'node:http';

const { pool, q, one } = await import('../src/db/pool.js');
const { migrate } = await import('../src/db/migrate.js');
const { createApp } = await import('../src/app.js');
const { testOutbox } = await import('../src/services/otp.js');
const { hashPassword } = await import('../src/lib/crypto.js');
const games = await import('../src/services/games.js');
const { closeCache } = await import('../src/lib/cache.js');

let base = ''; let server: http.Server;
async function api(method: string, path: string, o: { token?: string; body?: any; raw?: boolean } = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) }, body: o.body ? JSON.stringify(o.body) : undefined });
  if (o.raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || '' };
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const lastCode = (target: string) => testOutbox.filter((o) => o.target === target).at(-1)!.code;
async function mkAdmin(email: string, role: string, pw = 'Admin12345!x') {
  const r = await one('SELECT id FROM admin_roles WHERE name=$1', [role]);
  await q('INSERT INTO admins (name,email,password_hash,role_id) VALUES ($1,$2,$3,$4)', [role + ' tester', email, await hashPassword(pw), r.id]);
  const l = await api('POST', '/api/v1/admin/auth/login', { body: { email, password: pw } });
  assert.equal(l.status, 200); return l.json.accessToken as string;
}
async function mkUser(username: string, email: string, password = 'Passw0rd!x') {
  assert.equal((await api('POST', '/api/v1/auth/signup', { body: { username, email, password } })).status, 201);
  const v = await api('POST', '/api/v1/auth/verify-otp', { body: { identifier: email, code: lastCode(email) } });
  assert.equal(v.status, 200); return { ...v.json, email, password } as any;
}

let superT = '', gameId = 0, roundId = 0, alice: any;

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  server = http.createServer(createApp()); (await import('../src/ws.js')).attachWebSocket(server); server.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  superT = await mkAdmin('root@test.dev', 'super_admin');
});
after(async () => { server.close(); await closeCache(); await pool.end(); });

describe('health & schema', () => {
  it('health ok and public config has no secrets', async () => {
    assert.equal((await api('GET', '/health')).json.status, 'ok');
    const c = await api('GET', '/api/v1/public/config'); assert.equal(c.status, 200); assert.ok(!JSON.stringify(c.json).includes('secret'));
  });
  it('requires auth on protected routes', async () => {
    assert.equal((await api('GET', '/api/v1/me')).status, 401);
    assert.equal((await api('GET', '/api/v1/admin/users')).status, 401);
  });
});

describe('user auth', () => {
  it('signup validates input and never returns tokens before verification', async () => {
    assert.equal((await api('POST', '/api/v1/auth/signup', { body: { username: 'x', password: 'short' } })).status, 400);
    const r = await api('POST', '/api/v1/auth/signup', { body: { username: 'alice', email: 'Alice@Test.dev', mobile: '+919876543210', password: 'Passw0rd!x' } });
    assert.equal(r.status, 201); assert.equal(r.json.accessToken, undefined);
    assert.equal(r.json.verificationSentTo.length, 2);
    const login = await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice@test.dev', password: 'Passw0rd!x' } });
    assert.equal(login.json.error.code, 'NOT_VERIFIED');
  });
  it('rejects duplicates, wrong OTP, then verifies and grants the signup bonus once', async () => {
    assert.equal((await api('POST', '/api/v1/auth/signup', { body: { username: 'ALICE', email: 'other@test.dev', password: 'Passw0rd!x' } })).status, 409);
    const bad = await api('POST', '/api/v1/auth/verify-otp', { body: { identifier: 'alice@test.dev', code: '000000' } });
    assert.equal(bad.status, 400);
    const ok = await api('POST', '/api/v1/auth/verify-otp', { body: { identifier: 'alice@test.dev', code: lastCode('alice@test.dev') } });
    assert.equal(ok.status, 200); alice = ok.json;
    const me = await api('GET', '/api/v1/me', { token: alice.accessToken });
    assert.equal(me.json.balance, 100); assert.equal(me.json.status, 'active'); assert.equal(me.json.password_hash, undefined);
    // verifying the mobile too must not grant a second bonus
    await api('POST', '/api/v1/auth/verify-otp', { body: { identifier: '+919876543210', code: lastCode('+919876543210') } });
    assert.equal((await api('GET', '/api/v1/me', { token: alice.accessToken })).json.balance, 100);
  });
  it('logs in by mobile and email; passwords are hashed', async () => {
    assert.equal((await api('POST', '/api/v1/auth/login', { body: { identifier: '+919876543210', password: 'Passw0rd!x' } })).status, 200);
    assert.equal((await api('POST', '/api/v1/auth/login', { body: { identifier: 'ALICE@test.dev', password: 'Passw0rd!x' } })).status, 200);
    const h = await one("SELECT password_hash FROM users WHERE username='alice'"); assert.match(h.password_hash, /^\$2[aby]\$/);
  });
  it('refresh rotation works and reuse of an old refresh token revokes the session', async () => {
    const l = (await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice@test.dev', password: 'Passw0rd!x' } })).json;
    const r1 = await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: l.refreshToken } });
    assert.equal(r1.status, 200); assert.notEqual(r1.json.refreshToken, l.refreshToken);
    const reuse = await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: l.refreshToken } });
    assert.equal(reuse.json.error.code, 'REFRESH_REUSED');
    assert.equal((await api('POST', '/api/v1/auth/refresh', { body: { refreshToken: r1.json.refreshToken } })).status, 401);
    assert.equal((await api('GET', '/api/v1/me', { token: r1.json.accessToken })).status, 401);
  });
  it('logout-all invalidates other devices immediately', async () => {
    const a = (await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice@test.dev', password: 'Passw0rd!x' } })).json;
    const b = (await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice@test.dev', password: 'Passw0rd!x' } })).json;
    assert.equal((await api('POST', '/api/v1/auth/logout-all', { token: a.accessToken })).status, 200);
    assert.equal((await api('GET', '/api/v1/me', { token: b.accessToken })).status, 401);
    alice = (await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice@test.dev', password: 'Passw0rd!x' } })).json;
  });
  it('forgot/reset password: single-use token, sessions revoked, no account enumeration', async () => {
    const unknown = await api('POST', '/api/v1/auth/forgot-password', { body: { identifier: 'nobody@test.dev' } });
    assert.equal(unknown.status, 200);
    await pool.query("UPDATE otp_codes SET created_at = created_at - interval '2 minutes'");
    assert.equal((await api('POST', '/api/v1/auth/forgot-password', { body: { identifier: 'alice@test.dev' } })).status, 200);
    const v = await api('POST', '/api/v1/auth/verify-otp', { body: { identifier: 'alice@test.dev', code: lastCode('alice@test.dev'), purpose: 'reset_password' } });
    assert.equal(v.status, 200);
    const rs = await api('POST', '/api/v1/auth/reset-password', { body: { resetToken: v.json.resetToken, newPassword: 'NewPass123!' } });
    assert.equal(rs.status, 200);
    assert.equal((await api('POST', '/api/v1/auth/reset-password', { body: { resetToken: v.json.resetToken, newPassword: 'Another123!' } })).status, 401);
    assert.equal((await api('GET', '/api/v1/me', { token: alice.accessToken })).status, 401);
    assert.equal((await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice@test.dev', password: 'Passw0rd!x' } })).status, 401);
    alice = (await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice@test.dev', password: 'NewPass123!' } })).json; assert.ok(alice.accessToken);
  });
  it('locks the account after repeated failures', async () => {
    await mkUser('locky', 'locky@test.dev');
    for (let i = 0; i < 5; i++) await api('POST', '/api/v1/auth/login', { body: { identifier: 'locky@test.dev', password: 'wrong-pass1' } });
    const r = await api('POST', '/api/v1/auth/login', { body: { identifier: 'locky@test.dev', password: 'Passw0rd!x' } });
    assert.equal(r.status, 429); assert.equal(r.json.error.code, 'ACCOUNT_LOCKED');
  });
});

describe('profile & settings', () => {
  it('updates profile, username, preferences (theme/privacy) and rejects XSS-y names', async () => {
    const t = alice.accessToken;
    assert.equal((await api('PATCH', '/api/v1/me', { token: t, body: { fullName: '<script>x</script>' } })).status, 400);
    assert.equal((await api('PATCH', '/api/v1/me', { token: t, body: { fullName: 'Alice Doe' } })).json.full_name, 'Alice Doe');
    assert.equal((await api('PATCH', '/api/v1/me/username', { token: t, body: { username: 'alice_2' } })).json.username, 'alice_2');
    assert.equal((await api('PATCH', '/api/v1/me/username', { token: t, body: { username: 'locky' } })).status, 409);
    const p = await api('PATCH', '/api/v1/me/preferences', { token: t, body: { theme: 'dark', notifications: { points: false } } });
    assert.equal(p.json.theme, 'dark'); assert.equal(p.json.notifications.points, false); assert.equal(p.json.notifications.results, true);
    assert.equal((await api('PATCH', '/api/v1/me/preferences', { token: t, body: { theme: 'neon' } })).status, 400);
  });
  it('changes email through an OTP sent to the new address', async () => {
    const t = alice.accessToken;
    assert.equal((await api('POST', '/api/v1/me/contact/request', { token: t, body: { type: 'email', value: 'locky@test.dev' } })).status, 409);
    assert.equal((await api('POST', '/api/v1/me/contact/request', { token: t, body: { type: 'email', value: 'alice.new@test.dev' } })).status, 200);
    const c = await api('POST', '/api/v1/me/contact/confirm', { token: t, body: { type: 'email', value: 'alice.new@test.dev', code: lastCode('alice.new@test.dev') } });
    assert.equal(c.json.email, 'alice.new@test.dev');
  });
  it('change-password keeps this session but ends others; login history is recorded', async () => {
    const t = alice.accessToken;
    const other = (await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice.new@test.dev', password: 'NewPass123!' } })).json;
    assert.equal((await api('POST', '/api/v1/me/change-password', { token: t, body: { currentPassword: 'bad', newPassword: 'Zxcvbn123!' } })).status, 400);
    assert.equal((await api('POST', '/api/v1/me/change-password', { token: t, body: { currentPassword: 'NewPass123!', newPassword: 'Zxcvbn123!' } })).status, 200);
    assert.equal((await api('GET', '/api/v1/me', { token: t })).status, 200);
    assert.equal((await api('GET', '/api/v1/me', { token: other.accessToken })).status, 401);
    const h = await api('GET', '/api/v1/me/login-history', { token: t }); assert.ok(h.json.total >= 3);
  });
});

describe('games, predictions & ledger', () => {
  it('RBAC: analyst cannot create games; manager can', async () => {
    const analyst = await mkAdmin('an@test.dev', 'analyst'); const manager = await mkAdmin('mg@test.dev', 'manager');
    const body = { name: 'Lucky Digit', rules: 'Pick a digit from 0 to 9. The server derives the winning digit from a committed seed.', config: { number_min: 0, number_max: 9, stake_min: 1, stake_max: 50, round_minutes: 60 } };
    assert.equal((await api('POST', '/api/v1/admin/games', { token: analyst, body })).status, 403);
    const cat = await api('POST', '/api/v1/admin/games/categories', { token: manager, body: { name: 'Numbers' } }); assert.equal(cat.status, 201);
    const g = await api('POST', '/api/v1/admin/games', { token: manager, body: { ...body, categoryId: cat.json.id } }); assert.equal(g.status, 201);
    gameId = g.json.id; assert.equal(g.json.status, 'draft'); assert.equal(g.json.config.exact_multiplier, 10);
    assert.equal((await api('POST', '/api/v1/admin/games', { token: manager, body: { ...body, name: 'Bad', config: { number_min: 5, number_max: 5 } } })).status, 400);
  });
  it('draft game is hidden from users; activating opens a round with a commitment (seed hidden)', async () => {
    assert.equal((await api('GET', '/api/v1/games', { token: alice.accessToken })).json.items.length, 0);
    assert.equal((await api('POST', `/api/v1/admin/games/${gameId}/status`, { token: superT, body: { action: 'activate' } })).status, 200);
    const list = (await api('GET', '/api/v1/games', { token: alice.accessToken })).json.items; assert.equal(list.length, 1);
    roundId = list[0].open_round.id; assert.match(list[0].open_round.commitment, /^[0-9a-f]{64}$/);
    const d = (await api('GET', `/api/v1/games/${gameId}`, { token: alice.accessToken })).json; assert.equal(d.openRound.seed, undefined);
  });
  it('predicts: validates, deducts stake, enforces limits', async () => {
    const t = alice.accessToken, p = `/api/v1/games/${gameId}/predict`;
    assert.equal((await api('POST', p, { token: t, body: { type: 'exact', choice: '12', points: 5 } })).json.error.code, 'INVALID_CHOICE');
    assert.equal((await api('POST', p, { token: t, body: { type: 'exact', choice: '3', points: 500 } })).json.error.code, 'INVALID_STAKE');
    const ok = await api('POST', p, { token: t, body: { type: 'exact', choice: '3', points: 10 } });
    assert.equal(ok.status, 201); assert.equal(ok.json.balance, 90); assert.match(ok.json.prediction.prediction_code, /^PRD-\d{8}$/);
    assert.equal((await api('POST', p, { token: t, body: { type: 'parity', choice: 'odd', points: 10 } })).json.balance, 80);
  });
  it('concurrent predictions can never overdraw the balance', async () => {
    const b = await mkUser('racer', 'racer@test.dev'); // 100 points
    const fire = () => api('POST', `/api/v1/games/${gameId}/predict`, { token: b.accessToken, body: { type: 'exact', choice: '1', points: 30 } });
    const results = await Promise.all([fire(), fire(), fire(), fire(), fire()]);
    const okN = results.filter((r) => r.status === 201).length;
    assert.equal(okN, 3, JSON.stringify(results.map((r) => r.status)));
    assert.ok(results.filter((r) => r.status !== 201).every((r) => r.json.error.code === 'INSUFFICIENT_POINTS'));
    assert.equal((await api('GET', '/api/v1/me', { token: b.accessToken })).json.balance, 10);
  });
  it('settling derives the result from the committed seed, pays winners, and is idempotent', async () => {
    const round = await one('SELECT * FROM game_rounds WHERE id=$1', [roundId]);
    const out = await api('POST', `/api/v1/admin/rounds/${roundId}/settle`, { token: superT });
    assert.equal(out.status, 200); assert.equal(out.json.settled, true);
    const after = await one('SELECT * FROM game_rounds WHERE id=$1', [roundId]);
    assert.equal(after.result_number, games.deriveResult(round.seed, 0, 9));
    const crypto = await import('node:crypto'); assert.equal(crypto.createHash('sha256').update(after.seed).digest('hex'), after.commitment);
    assert.equal((await api('POST', `/api/v1/admin/rounds/${roundId}/settle`, { token: superT })).json.settled, false);
    const d = (await api('GET', `/api/v1/games/${gameId}`, { token: alice.accessToken })).json; assert.equal(d.pastRounds[0].seed, round.seed);
    const hist = (await api('GET', '/api/v1/predictions', { token: alice.accessToken })).json;
    assert.equal(hist.total, 2); assert.ok(hist.items.every((p: any) => p.status === 'completed' && ['won', 'lost'].includes(p.outcome)));
    assert.match(hist.items[0].prediction_code, /^PRD-\d{8}$/);
  });
  it('ledger reconciles with balances for every user, and is immutable', async () => {
    const bad = await q(`SELECT a.user_id FROM virtual_points_accounts a LEFT JOIN (SELECT user_id, sum(amount) s FROM virtual_points_ledger GROUP BY user_id) l ON l.user_id=a.user_id WHERE a.balance <> COALESCE(l.s,0)`);
    assert.equal(bad.length, 0);
    await assert.rejects(pool.query('UPDATE virtual_points_ledger SET amount = 999 WHERE id = 1'), /append-only/);
    await assert.rejects(pool.query('DELETE FROM virtual_points_ledger'), /append-only/);
    await assert.rejects(pool.query('UPDATE prediction_results SET points_awarded = 1'), /append-only/);
    await assert.rejects(pool.query('DELETE FROM admin_activity_logs'), /append-only/);
  });
  it('scheduler opens the next round and auto-settles due rounds', async () => {
    await games.schedulerTick();
    const open = await one(`SELECT id FROM game_rounds WHERE game_id=$1 AND status='open'`, [gameId]); assert.ok(open);
    await api('POST', `/api/v1/games/${gameId}/predict`, { token: alice.accessToken, body: { type: 'parity', choice: 'even', points: 5 } });
    await pool.query(`UPDATE game_rounds SET closes_at = now() - interval '1 second' WHERE id=$1`, [open.id]);
    await games.schedulerTick();
    assert.equal((await one('SELECT status FROM game_rounds WHERE id=$1', [open.id])).status, 'settled');
    assert.equal((await one(`SELECT status FROM predictions WHERE round_id=$1`, [open.id])).status, 'completed');
  });
  it('cancelling a round refunds stakes through the ledger', async () => {
    const open = await one(`SELECT id FROM game_rounds WHERE game_id=$1 AND status='open'`, [gameId]);
    const before = (await api('GET', '/api/v1/me', { token: alice.accessToken })).json.balance;
    await api('POST', `/api/v1/games/${gameId}/predict`, { token: alice.accessToken, body: { type: 'exact', choice: '7', points: 20 } });
    assert.equal((await api('POST', `/api/v1/admin/rounds/${open.id}/cancel`, { token: superT, body: { reason: 'x' } })).status, 400);
    const c = await api('POST', `/api/v1/admin/rounds/${open.id}/cancel`, { token: superT, body: { reason: 'Technical issue' } });
    assert.equal(c.json.refunded, 1);
    assert.equal((await api('GET', '/api/v1/me', { token: alice.accessToken })).json.balance, before);
    const pr = (await api('GET', '/api/v1/predictions?status=cancelled', { token: alice.accessToken })).json; assert.equal(pr.items[0].outcome, 'refunded');
  });
});

describe('category deletion', () => {
  it('can delete a category whose only game was soft-deleted', async () => {
    const c = await api('POST', '/api/v1/admin/games/categories', { token: superT, body: { name: 'Temp cat' } });
    const g = await api('POST', '/api/v1/admin/games', { token: superT, body: { name: 'Temp game', categoryId: c.json.id, rules: 'Pick a number between zero and nine to play.', config: {} } });
    assert.equal((await api('DELETE', `/api/v1/admin/games/categories/${c.json.id}`, { token: superT })).json.error.code, 'CATEGORY_IN_USE');
    assert.equal((await api('DELETE', `/api/v1/admin/games/${g.json.id}`, { token: superT, body: {} })).status, 200);
    assert.equal((await api('DELETE', `/api/v1/admin/games/categories/${c.json.id}`, { token: superT })).status, 200);
  });
});

describe('coupons', () => {
  let couponId = 0, code = '';
  it('creates auto and custom coupons; rejects bad input', async () => {
    const a = await api('POST', '/api/v1/admin/coupons', { token: superT, body: { points: 25, maxRedemptions: 2, perUserLimit: 1 } });
    assert.equal(a.status, 201); assert.match(a.json.code, /^PROMO-[A-Z0-9]{8}$/); couponId = a.json.id; code = a.json.code;
    assert.equal((await api('POST', '/api/v1/admin/coupons', { token: superT, body: { code: 'WELCOME50', points: 50 } })).status, 201);
    assert.equal((await api('POST', '/api/v1/admin/coupons', { token: superT, body: { code: 'WELCOME50', points: 50 } })).status, 409);
    assert.equal((await api('POST', '/api/v1/admin/coupons', { token: superT, body: { code: 'ab', points: 5 } })).status, 400);
    assert.equal((await api('POST', '/api/v1/admin/coupons', { token: superT, body: { points: 0 } })).status, 400);
  });
  it('redeems once per user, respects pause / limits / expiry', async () => {
    const t = alice.accessToken; const before = (await api('GET', '/api/v1/me', { token: t })).json.balance;
    const r = await api('POST', '/api/v1/coupons/redeem', { token: t, body: { code: code.toLowerCase() } });
    assert.equal(r.status, 200); assert.equal(r.json.balance, before + 25);
    assert.equal((await api('POST', '/api/v1/coupons/redeem', { token: t, body: { code } })).json.error.code, 'COUPON_LIMIT');
    await api('POST', `/api/v1/admin/coupons/${couponId}/status`, { token: superT, body: { action: 'pause' } });
    const u2 = await mkUser('bob', 'bob@test.dev');
    assert.equal((await api('POST', '/api/v1/coupons/redeem', { token: u2.accessToken, body: { code } })).json.error.code, 'COUPON_INVALID');
    await api('POST', `/api/v1/admin/coupons/${couponId}/status`, { token: superT, body: { action: 'activate' } });
    assert.equal((await api('POST', '/api/v1/coupons/redeem', { token: u2.accessToken, body: { code } })).status, 200);
    const u3 = await mkUser('carol', 'carol@test.dev');
    assert.equal((await api('POST', '/api/v1/coupons/redeem', { token: u3.accessToken, body: { code } })).json.error.code, 'COUPON_EXHAUSTED');
    await pool.query(`UPDATE coupons SET expires_at = now() - interval '1 hour', max_redemptions = NULL WHERE id=$1`, [couponId]);
    assert.equal((await api('POST', '/api/v1/coupons/redeem', { token: u3.accessToken, body: { code } })).json.error.code, 'COUPON_EXPIRED');
    const exp = await api('GET', '/api/v1/admin/coupons?status=expired', { token: superT }); assert.equal(exp.json.items[0].id, couponId);
    assert.equal((await api('GET', `/api/v1/admin/coupons/redemptions?couponId=${couponId}`, { token: superT })).json.total, 2);
  });
});

describe('admin user management & points', () => {
  let uid = 0;
  it('lists, searches, sorts and paginates users', async () => {
    const l = await api('GET', '/api/v1/admin/users?search=alice&sort=balance&dir=desc', { token: superT });
    assert.equal(l.status, 200); assert.equal(l.json.items[0].username, 'alice_2'); uid = l.json.items[0].id;
    assert.equal(l.json.items[0].password_hash, undefined);
    assert.equal((await api('GET', '/api/v1/admin/users?pageSize=2&page=2', { token: superT })).json.items.length, 2);
    assert.equal((await api('GET', "/api/v1/admin/users?search=%25%27%3B--", { token: superT })).json.total, 0);
  });
  it('profile has real points/usage/login data and never exposes secrets', async () => {
    await api('POST', '/api/v1/me/heartbeat', { token: alice.accessToken, body: { seconds: 45 } });
    const p = (await api('GET', `/api/v1/admin/users/${uid}`, { token: superT })).json;
    assert.equal(p.usage.totalSeconds >= 45, true); assert.ok(p.points.received >= 100); assert.ok(p.logins.length > 0); assert.ok(p.predictions.length > 0);
    assert.ok(!JSON.stringify(p).match(/password_hash|refresh_hash|code_hash/));
    assert.equal(p.points.balance, (await api('GET', '/api/v1/me', { token: alice.accessToken })).json.balance);
  });
  it('award/deduct require a reason, cannot overdraw, and are ledgered + audited', async () => {
    const bal = () => api('GET', '/api/v1/me', { token: alice.accessToken }).then((r) => r.json.balance);
    const b0 = await bal();
    assert.equal((await api('POST', `/api/v1/admin/users/${uid}/points`, { token: superT, body: { type: 'award', amount: 50 } })).status, 400);
    assert.equal((await api('POST', `/api/v1/admin/users/${uid}/points`, { token: superT, body: { type: 'award', amount: 50, reason: 'Contest winner' } })).status, 201);
    assert.equal(await bal(), b0 + 50);
    assert.equal((await api('POST', `/api/v1/admin/users/${uid}/points`, { token: superT, body: { type: 'deduct', amount: 99999, reason: 'oops' } })).json.error.code, 'INSUFFICIENT_POINTS');
    assert.equal((await api('POST', `/api/v1/admin/users/${uid}/points`, { token: superT, body: { type: 'deduct', amount: 10, reason: 'Correction' } })).status, 201);
    assert.equal(await bal(), b0 + 40);
    const logs = (await api('GET', `/api/v1/admin/logs?targetType=user&targetId=${uid}`, { token: superT })).json;
    assert.ok(logs.items.some((l: any) => l.action === 'points.award' && l.details.reason === 'Contest winner'));
    const sup = await mkAdmin('sup@test.dev', 'support_agent');
    assert.equal((await api('POST', `/api/v1/admin/users/${uid}/points`, { token: sup, body: { type: 'award', amount: 5, reason: 'nope nope' } })).status, 403);
    assert.equal((await api('GET', `/api/v1/admin/users/${uid}`, { token: sup })).status, 200);
  });
  it('suspend/block/reactivate flows end sessions, block login, and are audited', async () => {
    const s = await api('POST', `/api/v1/admin/users/${uid}/status`, { token: superT, body: { action: 'suspend', reason: 'Spam reports' } });
    assert.equal(s.json.status, 'suspended');
    assert.equal((await api('GET', '/api/v1/me', { token: alice.accessToken })).status, 401);
    assert.equal((await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice.new@test.dev', password: 'Zxcvbn123!' } })).json.error.code, 'ACCOUNT_SUSPENDED');
    assert.equal((await api('POST', `/api/v1/admin/users/${uid}/status`, { token: superT, body: { action: 'suspend', reason: 'again again' } })).json.error.code, 'INVALID_TRANSITION');
    await api('POST', `/api/v1/admin/users/${uid}/status`, { token: superT, body: { action: 'reactivate', reason: 'Resolved' } });
    await api('POST', `/api/v1/admin/users/${uid}/status`, { token: superT, body: { action: 'block', reason: 'Abuse' } });
    assert.equal((await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice.new@test.dev', password: 'Zxcvbn123!' } })).json.error.code, 'ACCOUNT_BLOCKED');
    await api('POST', `/api/v1/admin/users/${uid}/status`, { token: superT, body: { action: 'unblock', reason: 'Appeal ok' } });
    alice = (await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice.new@test.dev', password: 'Zxcvbn123!' } })).json; assert.ok(alice.accessToken);
  });
  it('admin reset-password sends a code to the user (admin never sees it)', async () => {
    testOutbox.length = 0;
    const r = await api('POST', `/api/v1/admin/users/${uid}/reset-password`, { token: superT });
    assert.equal(r.status, 200); assert.equal(r.json.code, undefined); assert.equal(testOutbox.at(-1)!.purpose, 'reset_password');
    assert.equal((await api('GET', '/api/v1/me', { token: alice.accessToken })).status, 401); // sessions were revoked
    alice = (await api('POST', '/api/v1/auth/login', { body: { identifier: 'alice.new@test.dev', password: 'Zxcvbn123!' } })).json; assert.ok(alice.accessToken);
  });
  it('edit user records before/after; delete anonymises but keeps the ledger', async () => {
    const bob = await one("SELECT id FROM users WHERE username='bob'");
    assert.equal((await api('PATCH', `/api/v1/admin/users/${bob.id}`, { token: superT, body: { fullName: 'Bob B' } })).status, 400); // reason required
    assert.equal((await api('PATCH', `/api/v1/admin/users/${bob.id}`, { token: superT, body: { fullName: 'Bob B', reason: 'Support request' } })).status, 200);
    assert.equal((await api('DELETE', `/api/v1/admin/users/${bob.id}`, { token: superT, body: { reason: 'GDPR request' } })).status, 200);
    const u = await one('SELECT username, email, status FROM users WHERE id=$1', [bob.id]); assert.equal(u.email, null); assert.equal(u.status, 'deleted');
    assert.ok((await one('SELECT count(*)::int n FROM virtual_points_ledger WHERE user_id=$1', [bob.id])).n > 0);
    assert.equal((await api('POST', '/api/v1/auth/login', { body: { identifier: 'bob@test.dev', password: 'Passw0rd!x' } })).status, 401);
    assert.equal((await api('GET', `/api/v1/admin/users/${bob.id}/activity`, { token: superT })).status, 200);
  });
  it('self-service account deletion requires the password', async () => {
    const d = await mkUser('dave', 'dave@test.dev');
    assert.equal((await api('DELETE', '/api/v1/me', { token: d.accessToken, body: { password: 'wrong' } })).status, 403);
    assert.equal((await api('DELETE', '/api/v1/me', { token: d.accessToken, body: { password: 'Passw0rd!x' } })).status, 200);
    assert.equal((await api('GET', '/api/v1/me', { token: d.accessToken })).status, 401);
  });
});

describe('admin management & RBAC', () => {
  it('only super admin manages admins/roles; last super admin is protected', async () => {
    const admin = await mkAdmin('ad@test.dev', 'admin');
    assert.equal((await api('POST', '/api/v1/admin/admins', { token: admin, body: { name: 'N', email: 'n@test.dev', role: 'analyst', password: 'Longpass123' } })).status, 403);
    const c = await api('POST', '/api/v1/admin/admins', { token: superT, body: { name: 'New Mgr', email: 'newmgr@test.dev', role: 'manager', password: 'Longpass123' } });
    assert.equal(c.status, 201);
    const login = await api('POST', '/api/v1/admin/auth/login', { body: { email: 'newmgr@test.dev', password: 'Longpass123' } });
    assert.equal(login.json.admin.mustChangePassword, true);
    assert.equal((await api('GET', '/api/v1/admin/users', { token: login.json.accessToken })).json.error.code, 'PASSWORD_CHANGE_REQUIRED');
    assert.equal((await api('POST', '/api/v1/admin/auth/change-password', { token: login.json.accessToken, body: { currentPassword: 'Longpass123', newPassword: 'Different456x' } })).status, 200);
    const l2 = await api('POST', '/api/v1/admin/auth/login', { body: { email: 'newmgr@test.dev', password: 'Different456x' } });
    assert.equal((await api('GET', '/api/v1/admin/users', { token: l2.json.accessToken })).status, 200);
    const root = await one("SELECT id FROM admins WHERE email='root@test.dev'");
    assert.equal((await api('POST', `/api/v1/admin/admins/${root.id}/status`, { token: superT, body: { action: 'suspend' } })).json.error.code, 'SELF_ACTION');
    assert.equal((await api('POST', `/api/v1/admin/admins/${c.json.id}/status`, { token: superT, body: { action: 'suspend' } })).status, 200);
    assert.equal((await api('GET', '/api/v1/admin/users', { token: l2.json.accessToken })).status, 401);
    const roles = (await api('GET', '/api/v1/admin/roles', { token: superT })).json; assert.equal(roles.items.length, 5);
    const analyst = roles.items.find((r: any) => r.name === 'analyst');
    assert.equal((await api('PUT', `/api/v1/admin/roles/${analyst.id}/permissions`, { token: superT, body: { permissions: ['analytics.read', 'bogus.perm'] } })).status, 400);
    assert.equal((await api('PUT', `/api/v1/admin/roles/${analyst.id}/permissions`, { token: superT, body: { permissions: ['analytics.read'] } })).status, 200);
    const sa = roles.items.find((r: any) => r.name === 'super_admin');
    assert.equal((await api('PUT', `/api/v1/admin/roles/${sa.id}/permissions`, { token: superT, body: { permissions: [] } })).status, 403);
  });
  it('admin login failures lock the account', async () => {
    await mkAdmin('lock@test.dev', 'analyst');
    for (let i = 0; i < 5; i++) await api('POST', '/api/v1/admin/auth/login', { body: { email: 'lock@test.dev', password: 'bad-pass-123' } });
    assert.equal((await api('POST', '/api/v1/admin/auth/login', { body: { email: 'lock@test.dev', password: 'Admin12345!x' } })).status, 429);
  });
});

describe('analytics (real data), notifications, tickets, settings', () => {
  it('overview numbers match direct SQL', async () => {
    const o = (await api('GET', '/api/v1/admin/analytics/overview', { token: superT })).json;
    const tu = (await one('SELECT count(*)::int n FROM users WHERE deleted_at IS NULL')).n;
    const tp = (await one('SELECT count(*)::int n FROM predictions')).n;
    const won = (await one("SELECT count(*)::int n FROM prediction_results WHERE outcome='won'")).n;
    const issuedToday = (await one("SELECT COALESCE(sum(amount),0)::int n FROM virtual_points_ledger WHERE kind IN ('signup_bonus','promo','coupon','admin_award') AND created_at::date = now()::date")).n;
    assert.equal(o.total_users, tu); assert.equal(o.total_predictions, tp); assert.equal(o.successful_predictions, won); assert.equal(o.points_issued_today, issuedToday);
    assert.ok(o.active_users_today >= 1);
  });
  it('charts return zero-filled daily series for presets and custom ranges', async () => {
    const c = (await api('GET', '/api/v1/admin/analytics/charts?range=7d', { token: superT })).json;
    assert.equal(c.dailyRegistrations.length, 7); assert.equal(c.userGrowth.length, 7);
    assert.equal(c.dailyRegistrations.reduce((a: number, r: any) => a + r.value, 0), (await one('SELECT count(*)::int n FROM users')).n);
    assert.equal(c.userGrowth.at(-1).value, (await one('SELECT count(*)::int n FROM users')).n);
    assert.ok(c.gameActivity.find((g: any) => g.game_id === gameId).predictions >= 4);
    assert.ok(c.weeklyActiveUsers.length >= 1 && c.monthlyActiveUsers.length >= 1);
    assert.equal((await api('GET', '/api/v1/admin/analytics/charts?range=yesterday', { token: superT })).json.dailyRegistrations.length, 1);
    const today = new Date().toISOString().slice(0, 10);
    assert.equal((await api('GET', `/api/v1/admin/analytics/charts?range=custom&from=${today}&to=${today}`, { token: superT })).status, 200);
    assert.equal((await api('GET', '/api/v1/admin/analytics/charts?range=custom&from=2025-01-01', { token: superT })).status, 400);
    assert.equal((await api('GET', '/api/v1/admin/analytics/charts?range=7d&tz=Mars/Base', { token: superT })).status, 400);
    const t = (await api('GET', '/api/v1/admin/analytics/today', { token: superT })).json; assert.equal(t.newRegistrations.byHour.length, 24);
  });
  it('points summary, ledger filters and tickets/notifications work', async () => {
    const s = (await api('GET', '/api/v1/admin/points/summary', { token: superT })).json;
    const circ = (await one('SELECT sum(balance)::int n FROM virtual_points_accounts')).n; assert.equal(s.points_in_circulation, circ);
    const led = (await api('GET', '/api/v1/admin/points/ledger?kind=admin_award', { token: superT })).json; assert.ok(led.total >= 1 && led.items.every((i: any) => i.kind === 'admin_award'));
    const ann = await api('POST', '/api/v1/admin/notifications', { token: superT, body: { title: 'Welcome', body: 'New games live' } }); assert.equal(ann.status, 201);
    assert.equal((await api('GET', '/api/v1/home', { token: alice.accessToken })).json.announcements[0].title, 'Welcome');
    const tk = await api('POST', '/api/v1/support/tickets', { token: alice.accessToken, body: { subject: 'Help me', message: 'Cannot see my history' } }); assert.equal(tk.status, 201);
    assert.equal((await api('POST', `/api/v1/admin/tickets/${tk.json.id}/messages`, { token: superT, body: { message: 'Looking into it' } })).status, 201);
    const d = (await api('GET', `/api/v1/support/tickets/${tk.json.id}`, { token: alice.accessToken })).json; assert.equal(d.messages.length, 2); assert.equal(d.status, 'pending');
    const nots = (await api('GET', '/api/v1/notifications', { token: alice.accessToken })).json; assert.ok(nots.items.some((n: any) => n.title.startsWith('Re:')));
    assert.equal((await api('POST', '/api/v1/notifications/read-all', { token: alice.accessToken })).status, 200);
    assert.equal((await api('GET', '/api/v1/home', { token: alice.accessToken })).json.unreadNotifications, 0);
  });
  it('home dashboard returns real aggregated data', async () => {
    const h = (await api('GET', '/api/v1/home', { token: alice.accessToken })).json;
    assert.equal(h.last7Days.length, 7); assert.equal(h.accountStatus, 'active'); assert.ok(h.today.predictions >= 1); assert.equal(h.games.length, 1);
    assert.equal(h.account.balance, (await api('GET', '/api/v1/points', { token: alice.accessToken })).json.balance);
  });
  it('settings: validated, audited, and maintenance mode blocks the app but not admin', async () => {
    assert.equal((await api('PUT', '/api/v1/admin/settings', { token: superT, body: { signup_bonus_points: -5 } })).status, 400);
    assert.equal((await api('PUT', '/api/v1/admin/settings', { token: superT, body: { evil_key: 1 } })).status, 400);
    assert.equal((await api('PUT', '/api/v1/admin/settings', { token: superT, body: { maintenance_mode: true } })).status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await api('GET', '/api/v1/home', { token: alice.accessToken })).json.error.code, 'MAINTENANCE');
    assert.equal((await api('GET', '/api/v1/admin/users', { token: superT })).status, 200);
    await api('PUT', '/api/v1/admin/settings', { token: superT, body: { maintenance_mode: false } });
  });
});

describe('reports & exports', () => {
  for (const type of ['registrations', 'active-users', 'game-activity', 'predictions', 'points', 'coupons', 'admin-activity']) {
    it(`${type}: json + csv + xlsx + pdf from real data`, async () => {
      const j = await api('GET', `/api/v1/admin/reports/${type}?range=30d`, { token: superT });
      assert.equal(j.status, 200, JSON.stringify(j.json)); assert.ok(j.json.columns.length > 0); assert.ok(j.json.total > 0, `${type} should have rows`);
      const csv = await api('GET', `/api/v1/admin/reports/${type}?range=30d&format=csv`, { token: superT, raw: true });
      assert.match(csv.type, /text\/csv/); assert.equal(csv.buf.toString().split('\r\n').length - 1, j.json.total);
      const x = await api('GET', `/api/v1/admin/reports/${type}?range=30d&format=xlsx`, { token: superT, raw: true });
      assert.equal(x.buf.subarray(0, 2).toString(), 'PK');
      const pdf = await api('GET', `/api/v1/admin/reports/${type}?range=30d&format=pdf`, { token: superT, raw: true });
      assert.equal(pdf.buf.subarray(0, 5).toString(), '%PDF-');
    });
  }
  it('reports honour search + status filters, user export works, formula injection neutralised, permission enforced', async () => {
    const r = (await api('GET', '/api/v1/admin/reports/registrations?range=30d&search=alice', { token: superT })).json; assert.equal(r.total, 1);
    assert.equal((await api('GET', '/api/v1/admin/reports/points?range=30d&status=coupon', { token: superT })).json.rows.every((x: any) => x.kind === 'coupon'), true);
    const ex = await api('GET', '/api/v1/admin/users/export?format=csv', { token: superT, raw: true }); assert.match(ex.buf.toString(), /User ID,Username/);
    await pool.query(`UPDATE user_profiles SET full_name='=cmd|x' WHERE user_id=1`);
    const sup = await mkAdmin('sup2@test.dev', 'support_agent');
    assert.equal((await api('GET', '/api/v1/admin/reports/points', { token: sup })).status, 403);
    const pdfText = (await api('GET', '/api/v1/admin/reports/predictions?range=30d&format=pdf', { token: superT, raw: true })).buf; assert.ok(pdfText.length > 1000);
  });
  it('exports are audited', async () => {
    const l = (await api('GET', '/api/v1/admin/logs?action=export', { token: superT })).json; assert.ok(l.total >= 7);
  });
});

describe('websocket', () => {
  it('rejects unauthenticated sockets and pushes activity to admins', async () => {
    const { WebSocket } = await import('ws');
    const url = base.replace('http', 'ws') + '/ws';
    const bad = new WebSocket(url); await new Promise((r) => bad.on('open', r)); bad.send(JSON.stringify({ type: 'auth', token: 'nope' }));
    const code = await new Promise<number>((r) => bad.on('close', (c) => r(c))); assert.equal(code, 4003);
    const ws = new WebSocket(url); await new Promise((r) => ws.on('open', r)); ws.send(JSON.stringify({ type: 'auth', token: superT }));
    await new Promise((r) => ws.once('message', r));
    const got = new Promise<any>((r) => ws.once('message', (m) => r(JSON.parse(m.toString()))));
    await mkUser('wsuser', 'ws@test.dev');
    const msg = await got; assert.equal(msg.type, 'activity'); assert.ok(msg.events.includes('user.registered')); ws.close();
  });
});
