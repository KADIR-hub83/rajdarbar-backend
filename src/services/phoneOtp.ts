import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { collection, nextId } from '../db/mongo.js';
import { badRequest, HttpError, tooMany } from '../lib/errors.js';
import { generateOtp, safeEqual } from '../lib/crypto.js';
import { testOutbox } from './otp.js';
import { getSettings } from './settings.js';

export type PhoneChannel = 'sms' | 'whatsapp' | 'auto';
const MAX_ATTEMPTS = 5;

/** Accepts "9876543210", "09876543210", "+91 98765-43210", "0091…" and returns E.164. */
export function normalizePhone(input: string): string {
  let s = input.trim().replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (!s.startsWith('+')) {
    if (/^0\d{10}$/.test(s)) s = s.slice(1);            // trunk prefix 0
    s = '+91' + s;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(s)) throw badRequest('Enter a valid mobile number', 'PHONE_INVALID');
  if (s.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(s)) throw badRequest('Enter a valid 10-digit Indian mobile number', 'PHONE_INVALID');
  const allowed = ['+91'];
  if (allowed.length && !allowed.some((c) => s.startsWith(c))) throw badRequest('OTP is not available for this country', 'PHONE_COUNTRY_NOT_SUPPORTED');
  return s;
}

export const maskPhone = (p: string) => p.slice(0, 3) + '*****' + p.slice(-2);

// HMAC with a server secret, so a leaked table can't be reversed by brute-forcing the 1M possible codes.
const hashCode = (phone: string, code: string) =>
  crypto.createHmac('sha256', env.JWT_USER_SECRET).update(`phone-otp:${phone}:${code}`).digest('hex');

async function deliverVia(phone: string, code: string, ttl: number, app: string) {
  if (!env.SMS_GATEWAY_BASE_URL || !env.SMS_GATEWAY_API_KEY) {
    throw new HttpError(
      503,
      'SMS_GATEWAY_NOT_CONFIGURED',
      'Android SMS Gateway is not configured'
    );
  }

  const text = `${code} is your ${app} verification code. It expires in ${ttl} minutes. Never share this code with anyone.`;
  const baseUrl = env.SMS_GATEWAY_BASE_URL.replace(/\/+$/, '');

  let res: Response;

  try {
    res = await fetch(`${baseUrl}/api/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': env.SMS_GATEWAY_API_KEY,
      },
      body: JSON.stringify({
        phone_number: phone,
        message: text,
        request_id: `phone-otp-${Date.now()}`,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new HttpError(
      502,
      'SMS_GATEWAY_UNAVAILABLE',
      'Android SMS Gateway is unavailable'
    );
  }

  if (!res.ok) {
    throw new HttpError(502, 'OTP_SEND_FAILED', 'Could not send the code right now. Please try again.');
  }

  let result: { success?: boolean };

  try {
    result = await res.json() as { success?: boolean };
  } catch {
    throw new HttpError(502, 'SMS_GATEWAY_INVALID_RESPONSE', 'Invalid response from Android SMS Gateway');
  }

  if (!result.success) {
    throw new HttpError(502, 'OTP_SEND_FAILED', 'SMS was not queued');
  }
}

export async function sendPhoneOtp(rawPhone: string, requested: PhoneChannel | undefined, ip?: string) {
  const phone = normalizePhone(rawPhone);
  const channel = requested ?? 'sms';
  if (channel === 'whatsapp') {
    throw badRequest('OTP is available only by SMS', 'SMS_ONLY');
  }
  const now = new Date();
  const otpCollection = collection<any>('phone_otps');
  const recent = await otpCollection.findOne({ phone, createdAt: { $gt: new Date(now.getTime() - 60_000) } });
  if (recent) throw tooMany('Please wait a minute before requesting another code');
  const hourly = await otpCollection.countDocuments({ phone, createdAt: { $gt: new Date(now.getTime() - 60 * 60_000) } });
  if (hourly >= 5) throw tooMany('Too many codes requested for this number. Try again later.');

  const settings = await getSettings();
  const ttl = settings.otp_ttl_minutes;
  const code = generateOtp();
  const id = await nextId('phone_otps');
  const doc = { id, phone, channel, codeHash: hashCode(phone, code), expiresAt: new Date(now.getTime() + ttl * 60_000), ip: ip ?? null, attempts: 0, consumedAt: null, createdAt: now, deliveredVia: null };
  await otpCollection.insertOne(doc);

  const via: 'sms' = 'sms';
  try {
    if (env.NODE_ENV === 'test') {
      testOutbox.push({ target: phone, code, purpose: 'phone_otp' });
    } else {
      await deliverVia(phone, code, ttl, settings.app_name);
    }
  } catch (e) {
    await otpCollection.deleteOne({ id });
    throw e;
  }
  await otpCollection.updateOne({ id }, { $set: { deliveredVia: via } });
  return { phone: maskPhone(phone), channel: via, expiresInMinutes: ttl, resendAfterSeconds: 60 };
}

export async function verifyPhoneOtp(rawPhone: string, code: string) {
  const phone = normalizePhone(rawPhone);
  const bad = new HttpError(400, 'OTP_INVALID', 'The code is incorrect or has expired');
  const otpCollection = collection<any>('phone_otps');
  const now = new Date();
  const candidate = await otpCollection.findOne({ phone, consumedAt: null, expiresAt: { $gt: now } }, { sort: { id: -1 } });
  if (!candidate || candidate.attempts >= MAX_ATTEMPTS) throw bad;
  const bumped = await otpCollection.findOneAndUpdate({ id: candidate.id, consumedAt: null, expiresAt: { $gt: now }, attempts: { $lt: MAX_ATTEMPTS } }, { $inc: { attempts: 1 } }, { returnDocument: 'after' });
  if (!bumped || !safeEqual(bumped.codeHash, hashCode(phone, code))) throw bad;
  const done = await otpCollection.updateOne({ id: bumped.id, consumedAt: null }, { $set: { consumedAt: new Date() } });
  if (done.modifiedCount !== 1) throw bad;
  return { verified: true, phone };
}
