import crypto from 'crypto';

// .env me: PAYOUT_ENC_KEY=<openssl rand -hex 32>
const KEY = Buffer.from(process.env.PAYOUT_ENC_KEY ?? '', 'hex');
const PEPPER = process.env.PAYOUT_HASH_PEPPER ?? 'change-me';

function assertKey() {
  if (KEY.length !== 32) throw new Error('PAYOUT_ENC_KEY must be 64 hex chars (32 bytes)');
}

export function encrypt(plain: string): string {
  assertKey();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}

export function decrypt(token: string): string {
  assertKey();
  const [iv, tag, enc] = token.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

export const hashValue = (v: string) =>
  crypto.createHmac('sha256', PEPPER).update(v).digest('hex');

export const last4 = (v: string) => v.slice(-4);