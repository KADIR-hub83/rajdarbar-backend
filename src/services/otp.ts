import { env } from '../config/env.js';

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
): Promise<string | undefined> {
  const app = (await getSettings()).app_name;
  const text = `${code} is your ${app} verification code. It expires soon. Never share this code.`;

  if (env.NODE_ENV === 'test') {
    testOutbox.push({ target, code, purpose });
    return undefined;
  }

  if (channel !== 'sms') {
    throw new HttpError(
      400,
      'MOBILE_OTP_ONLY',
      'OTP verification is available only by mobile SMS'
    );
  }

  // ANDROID SMS GATEWAY
  if (env.OTP_PROVIDER === 'android') {
    if (!env.SMS_GATEWAY_BASE_URL || !env.SMS_GATEWAY_API_KEY) {
      throw new HttpError(
        503,
        'SMS_GATEWAY_NOT_CONFIGURED',
        'Android SMS Gateway is not configured'
      );
    }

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
          phone_number: target,
          message: text,
          request_id: `otp-${Date.now()}`,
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
      throw new HttpError(
        502,
        'SMS_GATEWAY_FAILED',
        'Could not send SMS'
      );
    }

    let result: { success?: boolean };

    try {
      result = await res.json() as { success?: boolean };
    } catch {
      throw new HttpError(
        502,
        'SMS_GATEWAY_INVALID_RESPONSE',
        'Invalid response from Android SMS Gateway'
      );
    }

    if (!result.success) {
      throw new HttpError(
        502,
        'SMS_GATEWAY_FAILED',
        'SMS was not queued'
      );
    }

    return undefined;
  }

  // OTP FLOW PROVIDER
  if (env.OTP_PROVIDER === 'otpflow') {
    if (!env.OTPFLOW_API_KEY) {
      throw new HttpError(
        503,
        'OTPFLOW_NOT_CONFIGURED',
        'OTP Flow API key is not configured'
      );
    }

    const mobile = target.replace(/^\+91/, '');

    if (!/^[6-9]\d{9}$/.test(mobile)) {
      throw new HttpError(
        400,
        'INVALID_MOBILE',
        'OTP Flow requires a valid 10-digit Indian mobile number'
      );
    }

    const ttl = (await getSettings()).otp_ttl_minutes;

    const purposeLabel: Record<Purpose, string> = {
      verify_signup: 'registration',
      verify_contact: 'contact verification',
      reset_password: 'password reset',
    };

    let res: Response;

    try {
      res = await fetch(
        `${env.OTPFLOW_BASE_URL.replace(/\/+$/, '')}/send-otp`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.OTPFLOW_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            number: mobile,
            purpose: purposeLabel[purpose],
            ttl: Math.max(5, Math.min(120, ttl)),
            otp: code,
          }),
          signal: AbortSignal.timeout(15000),
        }
      );
    } catch {
      throw new HttpError(
        502,
        'OTPFLOW_UNAVAILABLE',
        'OTP Flow service is unavailable'
      );
    }

    let result: {
      success?: boolean;
      otp_id?: string;
      message?: string;
    };

    try {
      result = await res.json() as typeof result;
    } catch {
      throw new HttpError(
        502,
        'OTPFLOW_INVALID_RESPONSE',
        'Invalid response from OTP Flow'
      );
    }

    if (!res.ok || !result.success || !result.otp_id) {
      throw new HttpError(
        502,
        'OTPFLOW_SEND_FAILED',
        result.message || 'OTP Flow could not send the SMS'
      );
    }

    return result.otp_id;
  }

  throw new HttpError(
    503,
    'OTP_PROVIDER_UNSUPPORTED',
    'Configured OTP provider is not supported'
  );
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

if (channel !== 'sms') {
  throw new HttpError(
    400,
    'MOBILE_OTP_ONLY',
    'OTP verification is available only by mobile SMS'
  );
}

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

try {
  const otpFlowId = await deliver(channel, target, code, purpose);

  if (otpFlowId) {
    await otpCollection().updateOne(
      { id: otp.id },
      { $set: { otpFlowId } }
    );
  }
} catch (error) {
  // Failed delivery OTP ko unusable mark karo.
  await otpCollection().updateOne(
    { id: otp.id, consumedAt: null },
    { $set: { consumedAt: new Date() } }
  );

  throw error;
}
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


    // OTP FLOW PROVIDER VERIFICATION
  if (env.OTP_PROVIDER === 'otpflow') {
    if (!env.OTPFLOW_API_KEY || !row.otpFlowId) {
      throw new HttpError(
        503,
        'OTPFLOW_VERIFICATION_NOT_CONFIGURED',
        'OTP Flow verification is not configured for this OTP'
      );
    }

    let verifyRes: Response;

    try {
      verifyRes = await fetch(
        `${env.OTPFLOW_BASE_URL.replace(/\/+$/, '')}/verify-otp`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.OTPFLOW_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            otp_id: row.otpFlowId,
            otp: code,
          }),
          signal: AbortSignal.timeout(15000),
        }
      );
    } catch {
      throw new HttpError(
        502,
        'OTPFLOW_VERIFY_UNAVAILABLE',
        'OTP Flow verification service is unavailable'
      );
    }

    let verifyResult: {
      success?: boolean;
      verified?: boolean;
      message?: string;
    };

    try {
      verifyResult = await verifyRes.json() as typeof verifyResult;
    } catch {
      throw new HttpError(
        502,
        'OTPFLOW_VERIFY_INVALID_RESPONSE',
        'Invalid response from OTP Flow verification'
      );
    }

    if (
      !verifyRes.ok ||
      !verifyResult.success ||
      !verifyResult.verified
    ) {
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
