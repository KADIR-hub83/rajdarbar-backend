import { Router } from 'express';
import { z } from 'zod';
import { collection } from '../db/mongo.js';
import { hashPassword, sha256 } from '../lib/crypto.js';
import { HttpError, unauthorized } from '../lib/errors.js';
import { authLimiter, otpLimiter } from '../middleware/limits.js';
import { requireUser } from '../middleware/auth.js';
import {
  assertPasswordPolicy,
  findUserByIdentifier,
  issueSessionForUser,
  loginUser,
  passwordSchema,
  readResetToken,
  resetToken,
  signup,
  SignupBody,
  verifySignup,
} from '../services/auth.js';
import {
  channelOf,
  consumeOtp,
  maskTarget,
  normalizeTarget,
  sendOtp,
} from '../services/otp.js';
import {
  revokeAll,
  revokeSession,
  rotateSession,
  touchActivity,
} from '../services/sessions.js';

const r = Router();
const identifier = z.string().trim().min(3).max(254);
const code = z.string().regex(/^\d{6}$/, 'Code must be 6 digits');

r.post('/check-mobile', authLimiter, async (req, res) => {
  const b = z.object({
    mobile: z.string().trim().regex(/^\+[1-9]\d{7,14}$/),
  }).parse(req.body);

  const existing = await collection('users').findOne({
    mobile: b.mobile,
    deletedAt: null,
  });

  res.json({ exists: !!existing });
});

r.post('/signup', authLimiter, async (req, res) => {
  res.status(201).json(await signup(SignupBody.parse(req.body)));
});

r.post('/verify-otp', authLimiter, async (req, res) => {
  const b = z.object({
    identifier,
    code,
    purpose: z.enum(['verify_signup', 'reset_password']).default('verify_signup'),
    deviceInfo: z.string().max(200).optional(),
  }).parse(req.body);

  if (b.purpose === 'verify_signup') {
    const userId = await verifySignup(b.identifier, b.code);
    return res.json(await issueSessionForUser(req, userId, b.deviceInfo));
  }

  const target = normalizeTarget(b.identifier);
  const user = await findUserByIdentifier(target);

  const otp = await consumeOtp(target, 'reset_password', b.code);

  if (!user || otp.userId !== user.id || user.deletedAt) {
    throw new HttpError(400, 'OTP_INVALID', 'The code is incorrect or has expired');
  }

  res.json({ resetToken: resetToken(user.id, user.passwordHash) });
});

r.post('/resend-otp', otpLimiter, async (req, res) => {
  const b = z.object({
    identifier,
    purpose: z.enum(['verify_signup', 'reset_password']).default('verify_signup'),
  }).parse(req.body);

  const target = normalizeTarget(b.identifier);
  const user = await findUserByIdentifier(target);

  // Keep the response identical for unknown accounts.
  const verified = channelOf(target) === 'email'
    ? user?.emailVerifiedAt
    : user?.mobileVerifiedAt;

  const eligible = !!user && (
    b.purpose === 'reset_password'
      ? !!verified && !user.deletedAt
      : !verified && user.status === 'pending'
  );

  if (eligible && user) {
    await sendOtp(user.id, target, b.purpose);
  }

  res.json({
    ok: true,
    message: 'If the account exists, a new code has been sent.',
  });
});

r.post('/login', authLimiter, async (req, res) => {
  const b = z.object({
    identifier,
    password: z.string().min(1).max(128),
    deviceInfo: z.string().max(200).optional(),
  }).parse(req.body);

  res.json(await loginUser(req, b.identifier, b.password, b.deviceInfo));
});

r.post('/refresh', authLimiter, async (req, res) => {
  const { refreshToken } = z.object({
    refreshToken: z.string().min(10).max(200),
  }).parse(req.body);

  const tokenData = await rotateSession('user', refreshToken);

  const user = await collection('users').findOne(
    { id: tokenData.subjectId, deletedAt: null },
    { projection: { id: 1, username: 1 } }
  );

  if (!user) {
    throw unauthorized('Session has ended, please sign in again', 'SESSION_ENDED');
  }

  // The refresh token's session ID is the prefix before the first dot.
  const sessionId = refreshToken.split('.')[0];
  await touchActivity(tokenData.subjectId, sessionId);

  res.json({
    user,
    accessToken: tokenData.accessToken,
    refreshToken: tokenData.refreshToken,
    expiresIn: tokenData.expiresIn,
  });
});

r.post('/logout', requireUser, async (req, res) => {
  await revokeSession(req.user!.sid);
  res.json({ ok: true });
});

r.post('/logout-all', requireUser, async (req, res) => {
  await revokeAll('user', req.user!.id);
  res.json({ ok: true });
});

r.post('/forgot-password', otpLimiter, async (req, res) => {
  const { identifier: id } = z.object({ identifier }).parse(req.body);
  const target = normalizeTarget(id);
  const user = await findUserByIdentifier(target);

  const verified = user && (
    channelOf(target) === 'email'
      ? user.emailVerifiedAt
      : user.mobileVerifiedAt
  ) && user.status !== 'deleted' && !user.deletedAt;

  if (verified && user) {
    try {
      await sendOtp(user.id, target, 'reset_password');
    } catch (e: any) {
      if (e.status !== 429) throw e;
    }
  }

  res.json({
    ok: true,
    message: 'If a verified account exists, a code has been sent.',
    target: maskTarget(target),
  });
});

r.post('/reset-password', authLimiter, async (req, res) => {
  const b = z.object({
    resetToken: z.string().min(20),
    newPassword: passwordSchema,
  }).parse(req.body);

  await assertPasswordPolicy(b.newPassword);

  const tokenData = readResetToken(b.resetToken);

  const user = await collection('users').findOne({
    id: tokenData.userId,
    deletedAt: null,
  });

  if (
    !user ||
    sha256(user.passwordHash).slice(0, 16) !== tokenData.ph
  ) {
    throw unauthorized('Reset link has expired, start again', 'RESET_TOKEN_INVALID');
  }

  const newHash = await hashPassword(b.newPassword);

  const updated = await collection('users').updateOne(
    {
      id: user.id,
      passwordHash: user.passwordHash,
      deletedAt: null,
    },
    {
      $set: {
        passwordHash: newHash,
        failedLogins: 0,
        lockedUntil: null,
        updatedAt: new Date(),
      },
    }
  );

  if (updated.modifiedCount !== 1) {
    throw unauthorized('Reset link has expired, start again', 'RESET_TOKEN_INVALID');
  }

  await revokeAll('user', user.id);

  res.json({
    ok: true,
    message: 'Password updated. Please sign in.',
  });
});

export default r;
