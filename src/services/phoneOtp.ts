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
    s = env.OTP_DEFAULT_COUNTRY_CODE + s;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(s)) throw badRequest('Enter a valid mobile number', 'PHONE_INVALID');
  if (s.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(s)) throw badRequest('Enter a valid 10-digit Indian mobile number', 'PHONE_INVALID');
  const allowed = env.OTP_ALLOWED_COUNTRY_CODES.split(',').map((c) => c.trim()).filter(Boolean);
  if (allowed.length && !allowed.some((c) => s.startsWith(c))) throw badRequest('OTP is not available for this country', 'PHONE_COUNTRY_NOT_SUPPORTED');
  return s;
}

export const maskPhone = (p: string) => p.slice(0, 3) + '*****' + p.slice(-2);

// HMAC with a server secret, so a leaked table can't be reversed by brute-forcing the 1M possible codes.
const hashCode = (phone: string, code: string) =>
  crypto.createHmac('sha256', env.JWT_USER_SECRET).update(`phone-otp:${phone}:${code}`).digest('hex');

async function twilioSend(to: string, from: string, params: Record<string, string>) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) throw new HttpError(503, 'OTP_NOT_CONFIGURED', 'OTP delivery is not configured');
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: to, From: from, ...params }),
  });
  if (!res.ok) {
    const err: any = await res.json().catch(() => null);
    console.error(`[otp] provider rejected message (${res.status}) code=${err?.code} ${err?.message ?? ''}`);
    throw new HttpError(502, 'OTP_SEND_FAILED', 'Could not send the code right now. Please try again.');
  }
}

async function deliverVia(via: 'sms' | 'whatsapp', phone: string, code: string, ttl: number, app: string) {
  const sender = env.OTP_SENDER_NUMBER || env.TWILIO_FROM;
  if (!sender) throw new HttpError(503, 'OTP_NOT_CONFIGURED', 'OTP sender number is not configured (OTP_SENDER_NUMBER)');
  const text = `${code} is your ${app} verification code. It expires in ${ttl} minutes. Never share this code with anyone.`;
  if (via === 'sms') return twilioSend(phone, sender, { Body: text });
  const wa = { To: `whatsapp:${phone}` };
  const from = `whatsapp:${sender}`;
  if (env.TWILIO_WHATSAPP_CONTENT_SID) return twilioSend(wa.To, from, { ContentSid: env.TWILIO_WHATSAPP_CONTENT_SID, ContentVariables: JSON.stringify({ 1: code }) });
  return twilioSend(wa.To, from, { Body: text });
}

export async function sendPhoneOtp(rawPhone: string, requested: PhoneChannel | undefined, ip?: string) {
  const phone = normalizePhone(rawPhone);
  const channel = requested ?? env.OTP_DEFAULT_CHANNEL;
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

  let via: 'sms' | 'whatsapp' = channel === 'sms' ? 'sms' : 'whatsapp';
  try {
    if (env.NODE_ENV === 'test') testOutbox.push({ target: phone, code, purpose: 'phone_otp' });
    else if (env.OTP_PROVIDER === 'console') console.log(`[DEV-ONLY OTP] ${via} -> ${phone}: ${code}`);
    else {
      try { await deliverVia(via, phone, code, ttl, settings.app_name); }
      catch (e) {
        if (channel !== 'auto') throw e;
        via = 'sms';
        await deliverVia('sms', phone, code, ttl, settings.app_name);
      }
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
