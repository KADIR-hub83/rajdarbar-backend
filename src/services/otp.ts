import { env } from '../config/env.js';

import nodemailer from 'nodemailer';
import type { Document } from 'mongodb';
import { collection, nextId } from '../db/mongo.js';
import type { OtpCode } from '../models/types.js';
import { generateOtp, safeEqual, sha256 } from '../lib/crypto.js';
import { HttpError, tooMany } from '../lib/errors.js';
import { getSettings } from './settings.js';

export type Channel = 'sms' | 'email';
export type Purpose = 'verify_signup' | 'verify_contact' | 'reset_password';

type StoredOtp = OtpCode & Document;

/** Test-only capture of outgoing codes. Never populated outside NODE_ENV=test. */
export const testOutbox: { target: string; code: string; purpose: string }[] = [];

export const channelOf = (target: string): Channel =>
  target.startsWith('+') ? 'sms' : 'email';

export const normalizeTarget = (t: string) =>
  t.trim().startsWith('+') ? t.trim() : t.trim().toLowerCase();

export const maskTarget = (t: string) =>
  t.includes('@')
    ? t.replace(/^(.).*(@.*)$/, '$1***$2')
    : t.slice(0, 3) + '*****' + t.slice(-2);

function otpCollection() {
  return collection<StoredOtp>('otp_codes');
}

async function deliver(
  channel: Channel,
  target: string,
  code: string,
  purpose: Purpose
) {
  const app = (await getSettings()).app_name;
  const text = `${code} is your ${app} verification code. It expires soon. Never share this code.`;

  if (env.NODE_ENV === 'test') {
    testOutbox.push({ target, code, purpose });
    return;
  }

  if (env.OTP_PROVIDER === 'console') {
    console.log(`[DEV-ONLY OTP] ${channel} -> ${target} (${purpose}): ${code}`);
    return;
  }

  if (channel === 'email') {
    if (!env.SMTP_URL || !env.MAIL_FROM) {
      throw new HttpError(
        503,
        'EMAIL_NOT_CONFIGURED',
        'Email delivery is not configured (SMTP_URL, MAIL_FROM)'
      );
    }

    await nodemailer.createTransport(env.SMTP_URL).sendMail({
      from: env.MAIL_FROM,
      to: target,
      subject: `${app} verification code`,
      text,
    });
    return;
  }

  const from = env.OTP_SENDER_NUMBER || env.TWILIO_FROM;

  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !from) {
    throw new HttpError(
      503,
      'SMS_NOT_CONFIGURED',
      'SMS delivery is not configured (TWILIO_*)'
    );
  }

  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`,
    {
      method: 'POST',
      headers: {
        Authorization:
          'Basic ' +
          Buffer.from(
            `${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`
          ).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        To: target,
        From: from,
        Body: text,
      }),
    }
  );

  if (!res.ok) {
    throw new HttpError(502, 'SMS_FAILED', 'Could not send the SMS');
  }
}

/**
 * MongoDB OTP creation.
 * The optional legacy argument temporarily keeps old PostgreSQL callers
 * compiling during the migration. It is not used.
 */
export async function sendOtp(
  userId: number | null,
  target: string,
  purpose: Purpose,
  _legacyDb?: unknown
) {
  const now = new Date();

  const recent = await otpCollection().findOne({
    target,
    purpose,
    createdAt: { $gt: new Date(now.getTime() - 60_000) },
  });

  if (recent) {
    throw tooMany('Please wait a minute before requesting another code');
  }

  const sent = await otpCollection().countDocuments({
    target,
    createdAt: { $gt: new Date(now.getTime() - 60 * 60 * 1000) },
  });

  if (sent >= 5) {
    throw tooMany('Too many codes requested for this contact. Try again later.');
  }

  const code = generateOtp();
  const ttl = (await getSettings()).otp_ttl_minutes;
  const channel = channelOf(target);

  const otp: OtpCode = {
    id: await nextId('otp_codes'),
    userId,
    target,
    channel,
    purpose,
    codeHash: sha256(`${target}:${purpose}:${code}`),
    attempts: 0,
    expiresAt: new Date(now.getTime() + ttl * 60_000),
    consumedAt: null,
    createdAt: now,
  };

  await otpCollection().insertOne(otp as StoredOtp);

  await deliver(channel, target, code, purpose);
}

/**
 * Validates and consumes a Mongo OTP.
 * Maximum 5 attempts. Correct OTPs are consumed atomically.
 *
 * Optional legacy argument is ignored during the ongoing migration.
 */
export async function consumeOtp(
  target: string,
  purpose: Purpose,
  code: string,
  _legacyDb?: unknown
) {
  const now = new Date();

  const row = await otpCollection()
    .find({
      target,
      purpose,
      consumedAt: null,
      expiresAt: { $gt: now },
    })
    .sort({ id: -1 })
    .limit(1)
    .next();

  const bad = new HttpError(
    400,
    'OTP_INVALID',
    'The code is incorrect or has expired'
  );

  if (!row || row.attempts >= 5) {
    throw bad;
  }

  const expectedHash = sha256(`${target}:${purpose}:${code}`);

  if (!safeEqual(row.codeHash, expectedHash)) {
    await otpCollection().updateOne(
      {
        id: row.id,
        consumedAt: null,
        attempts: { $lt: 5 },
      },
      {
        $inc: { attempts: 1 },
      }
    );

    throw bad;
  }

  const consumed = await otpCollection().updateOne(
    {
      id: row.id,
      codeHash: expectedHash,
      consumedAt: null,
      expiresAt: { $gt: new Date() },
      attempts: { $lt: 5 },
    },
    {
      $set: { consumedAt: new Date() },
    }
  );

  if (consumed.modifiedCount !== 1) {
    throw bad;
  }

  return {
    ...row,
    consumedAt: new Date(),
  };
}
