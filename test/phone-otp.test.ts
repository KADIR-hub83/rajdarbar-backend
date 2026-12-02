process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://app:app@localhost:5432/gamedb_test';
process.env.JWT_USER_SECRET = 'u'.repeat(40);
process.env.JWT_ADMIN_SECRET = 'a'.repeat(40);
process.env.SCHEDULER_ENABLED = 'false';
process.env.OTP_SENDER_NUMBER = '+917760172353';

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import http from 'node:http';

const { pool } = await import('../src/db/pool.js');
const { migrate } = await import('../src/db/migrate.js');
const { createApp } = await import('../src/app.js');
const { testOutbox } = await import('../src/services/otp.js');
const { closeCache } = await import('../src/lib/cache.js');

let base = ''; let server: http.Server;
async function api(path: string, body: any) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as any };
}
const lastCode = (p: string) => testOutbox.filter((o) => o.target === p).at(-1)!.code;
const expire = () => pool.query("UPDATE phone_otps SET created_at = created_at - interval '2 minutes'");

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  server = http.createServer(createApp()); server.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { server.close(); await closeCache(); await pool.end(); });

describe('standalone phone OTP', () => {
  it('sends to a normalized number and verifies once', async () => {
    const s = await api('/api/v1/otp/send', { phone: '98765 43210', channel: 'whatsapp' });
    assert.equal(s.status, 200); assert.equal(s.json.phone, '+91*****10');
    const code = lastCode('+919876543210');
    assert.equal((await api('/api/v1/otp/verify', { phone: '+919876543210', code })).json.verified, true);
    assert.equal((await api('/api/v1/otp/verify', { phone: '+919876543210', code })).status, 400); // single use
  });
  it('rejects bad numbers and unsupported countries', async () => {
    assert.equal((await api('/api/v1/otp/send', { phone: '12345678' })).status, 400);
    assert.equal((await api('/api/v1/otp/send', { phone: '+14155550123' })).json.error.code, 'PHONE_COUNTRY_NOT_SUPPORTED');
  });
  it('enforces 60s cooldown', async () => {
    assert.equal((await api('/api/v1/otp/send', { phone: '9123456780' })).status, 200);
    assert.equal((await api('/api/v1/otp/send', { phone: '9123456780' })).status, 429);
  });
  it('locks the code after 5 wrong attempts, even for the right code', async () => {
    await api('/api/v1/otp/send', { phone: '9000000001' });
    const code = lastCode('+919000000001');
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.equal((await api('/api/v1/otp/verify', { phone: '9000000001', code: wrong })).status, 400);
    assert.equal((await api('/api/v1/otp/verify', { phone: '9000000001', code })).status, 400);
  });
  it('a new code invalidates nothing wrongly: latest code works after resend', async () => {
    await api('/api/v1/otp/send', { phone: '9000000002' }); await expire();
    await api('/api/v1/otp/send', { phone: '9000000002' });
    assert.equal((await api('/api/v1/otp/verify', { phone: '9000000002', code: lastCode('+919000000002') })).status, 200);
  });
});
