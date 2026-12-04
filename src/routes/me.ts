import { Router } from 'express';
import { z } from 'zod';
import { collection, withMongoTransaction } from '../db/mongo.js';
import { isMongoDuplicateKey } from '../db/mongo.js';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { paged, pageQ, plainText, offsetOf } from '../lib/http.js';
import { assertPasswordPolicy, emailSchema, mobileSchema, passwordSchema, usernameSchema } from '../services/auth.js';
import { consumeOtp, channelOf, normalizeTarget, sendOtp } from '../services/otp.js';
import { revokeAll, revokeSession, touchActivity } from '../services/sessions.js';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';

const r = Router();

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
  },
  fileFilter: (_req, file, callback) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];

    if (!allowedTypes.includes(file.mimetype)) {
      return callback(
        new HttpError(
          400,
          'AVATAR_INVALID_TYPE',
          'Only JPG, PNG and WEBP images are allowed'
        )
      );
    }

    callback(null, true);
  },
});

const users = () => collection('users');
const profiles = () => collection('user_profiles');
const sessions = () => collection('user_sessions');
const history = () => collection('login_history');
const ledger = () => collection('virtual_points_ledger');
const wallets = () => collection('virtual_points_accounts');
const bankVerificationRequests = () =>
  collection('bank_verification_requests');

/** Keep the API response keys compatible with the existing frontend. */
export async function accountView(id: number) {
  const [u, p, w] = await Promise.all([
    users().findOne({ id, deletedAt: null }),
    profiles().findOne({ userId: id }),
    wallets().findOne({ userId: id }),
  ]);

  if (!u) return null;

  const prefs = p?.preferences ?? {
    theme: 'system',
    language: 'en',
    notifications: { announcements: true, points: true, results: true },
    privacy: { locationConsent: false },
  };

  return {
    id: u.id,
    username: u.username,
    email: u.email,
    mobile: u.mobile,
    email_verified_at: u.emailVerifiedAt,
    mobile_verified_at: u.mobileVerifiedAt,
    status: u.status,
    created_at: u.createdAt,
    last_login_at: u.lastLoginAt,
    last_active_at: u.lastActiveAt,
    full_name: p?.fullName ?? null,
    avatar_url: p?.avatarUrl ?? null,
    preferences: {
      ...prefs,
      privacy: {
        ...prefs.privacy,
        location_consent: prefs.privacy?.locationConsent ?? false,
      },
    },
    balance: w?.balance ?? 0,
  };
}

r.get('/', async (req, res) => {
  res.json(await accountView(req.user!.id));
});

r.patch('/', async (req, res) => {
  const b = z.object({
    fullName: plainText(1, 80).nullable().optional(),
    avatarUrl: z.url().max(500).nullable().optional(),
  }).parse(req.body);

  const update: Record<string, unknown> = { updatedAt: new Date() };
  if ('fullName' in b) update.fullName = b.fullName ?? null;
  if ('avatarUrl' in b) update.avatarUrl = b.avatarUrl ?? null;

  await profiles().updateOne(
    { userId: req.user!.id },
    { $set: update }
  );

  res.json(await accountView(req.user!.id));
});

r.patch('/username', async (req, res) => {
  const { username } = z.object({ username: usernameSchema }).parse(req.body);

  try {
    const result = await users().updateOne(
      { id: req.user!.id, deletedAt: null },
      {
        $set: {
          username,
          usernameLower: username.toLowerCase(),
          updatedAt: new Date(),
        },
      }
    );

    if (!result.matchedCount) throw notFound('User not found');
  } catch (e) {
    if (isMongoDuplicateKey(e)) {
      throw conflict('That username is taken', 'USERNAME_TAKEN');
    }
    throw e;
  }

  res.json(await accountView(req.user!.id));
});


r.post('/avatar', avatarUpload.single('avatar'), async (req, res) => {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new HttpError(
      500,
      'AVATAR_STORAGE_NOT_CONFIGURED',
      'Avatar storage is not configured'
    );
  }

  if (!req.file) {
    throw new HttpError(
      400,
      'AVATAR_REQUIRED',
      'Please select a profile image'
    );
  }

  const userId = req.user!.id;

  const extensionByType: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
  };

  const extension = extensionByType[req.file.mimetype];

  if (!extension) {
    throw new HttpError(
      400,
      'AVATAR_INVALID_TYPE',
      'Only JPG, PNG and WEBP images are allowed'
    );
  }

  const bucket = 'rajdarbar-profile-photo';
  const supabaseUrl = env.SUPABASE_URL.replace(/\/+$/, '');
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;

  // Keep old avatar URL so its storage object can be deleted after replacement.
  const oldProfile = await profiles().findOne({ userId });
  const oldAvatarUrl =
    typeof oldProfile?.avatarUrl === 'string'
      ? oldProfile.avatarUrl
      : null;

  const filePath = `${userId}/${randomUUID()}.${extension}`;

  const uploadUrl =
    `${supabaseUrl}/storage/v1/object/${bucket}/${filePath}`;

  const uploadResponse = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': req.file.mimetype,
      'x-upsert': 'true',
    },
    body: new Uint8Array(req.file.buffer),
  });

  if (!uploadResponse.ok) {
    const errorText = await uploadResponse.text();

    console.error('Supabase avatar upload failed:', errorText);

    throw new HttpError(
      502,
      'AVATAR_UPLOAD_FAILED',
      'Could not upload profile image'
    );
  }

  const avatarUrl =
    `${supabaseUrl}/storage/v1/object/public/${bucket}/${filePath}`;

  // Update MongoDB first. Never delete the old image before this succeeds.
  await profiles().updateOne(
    { userId },
    {
      $set: {
        avatarUrl,
        updatedAt: new Date(),
      },
    },
    { upsert: true }
  );

  // Delete the previous object only if it belongs to our own Supabase bucket.
  if (oldAvatarUrl && oldAvatarUrl !== avatarUrl) {
    try {
      const oldUrl = new URL(oldAvatarUrl);
      const expectedUrl = new URL(supabaseUrl);

      const publicPrefix =
        `/storage/v1/object/public/${bucket}/`;

      if (
        oldUrl.origin === expectedUrl.origin &&
        oldUrl.pathname.startsWith(publicPrefix)
      ) {
        const oldFilePath = decodeURIComponent(
          oldUrl.pathname.slice(publicPrefix.length)
        );

        if (oldFilePath && !oldFilePath.includes('..')) {
          const deleteResponse = await fetch(
            `${supabaseUrl}/storage/v1/object/${bucket}`,
            {
              method: 'DELETE',
              headers: {
                apikey: serviceKey,
                Authorization: `Bearer ${serviceKey}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                prefixes: [oldFilePath],
              }),
            }
          );

          if (!deleteResponse.ok) {
            const deleteError = await deleteResponse.text();

            console.error(
              'Old Supabase avatar deletion failed:',
              deleteError
            );
          }
        }
      }
    } catch (error) {
      // Cleanup failure must not undo the successful profile photo update.
      console.error('Old avatar cleanup error:', error);
    }
  }

  res.json(await accountView(userId));
});


r.post('/change-password', async (req, res) => {
  const b = z.object({
    currentPassword: z.string().min(1),
    newPassword: passwordSchema,
  }).parse(req.body);

  await assertPasswordPolicy(b.newPassword);

  const u = await users().findOne({ id: req.user!.id, deletedAt: null });
  if (!u) throw notFound('User not found');

  if (!(await verifyPassword(b.currentPassword, u.passwordHash))) {
    throw new HttpError(400, 'WRONG_PASSWORD', 'Current password is incorrect');
  }

  const newHash = await hashPassword(b.newPassword);

  const result = await users().updateOne(
    { id: u.id, passwordHash: u.passwordHash, deletedAt: null },
    { $set: { passwordHash: newHash, updatedAt: new Date() } }
  );

  if (result.modifiedCount !== 1) {
    throw new HttpError(409, 'PASSWORD_CHANGE_CONFLICT', 'Password changed concurrently; please try again');
  }

  // Sign out all other devices, preserve this current session.
  await revokeAll('user', req.user!.id, req.user!.sid);
  res.json({ ok: true });
});

// Change email/mobile by verifying OTP sent to the new contact.
const ContactBody = z.object({
  type: z.enum(['email', 'mobile']),
  value: z.string().trim(),
});

const parseContact = (b: z.infer<typeof ContactBody>) =>
  b.type === 'email' ? emailSchema.parse(b.value) : mobileSchema.parse(b.value);

r.post('/contact/request', async (req, res) => {
  const b = ContactBody.parse(req.body);
  const value = normalizeTarget(parseContact(b));

  const taken = await users().findOne({
    id: { $ne: req.user!.id },
    deletedAt: null,
    $or: [
      { emailLower: value.toLowerCase() },
      { mobile: value },
    ],
  });

  if (taken) {
    throw conflict('That contact is already used by another account', 'CONTACT_TAKEN');
  }

  await sendOtp(req.user!.id, value, 'verify_contact');
  res.json({ ok: true });
});

r.post('/contact/confirm', async (req, res) => {
  const b = ContactBody.extend({
    code: z.string().regex(/^\d{6}$/),
  }).parse(req.body);

  const value = normalizeTarget(parseContact(b));
  const otp = await consumeOtp(value, 'verify_contact', b.code);

  if (otp.userId !== req.user!.id) {
    throw new HttpError(400, 'OTP_INVALID', 'The code is incorrect or has expired');
  }

  const now = new Date();

  try {
    if (channelOf(value) === 'email') {
      await users().updateOne(
        { id: req.user!.id, deletedAt: null },
        {
          $set: {
            email: value,
            emailLower: value.toLowerCase(),
            emailVerifiedAt: now,
            updatedAt: now,
          },
        }
      );
    } else {
      await users().updateOne(
        { id: req.user!.id, deletedAt: null },
        {
          $set: {
            mobile: value,
            mobileVerifiedAt: now,
            updatedAt: now,
          },
        }
      );
    }
  } catch (e) {
    if (isMongoDuplicateKey(e)) {
      throw conflict('That contact is already used by another account', 'CONTACT_TAKEN');
    }
    throw e;
  }

  res.json(await accountView(req.user!.id));
});

const Prefs = z.object({
  theme: z.enum(['light', 'dark', 'system']).optional(),
  language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).optional(),
  notifications: z.object({
    announcements: z.boolean(),
    points: z.boolean(),
    results: z.boolean(),
  }).partial().optional(),
  privacy: z.object({
    location_consent: z.boolean(),
  }).partial().optional(),
}).partial();

r.get('/preferences', async (req, res) => {
  const p = await profiles().findOne({ userId: req.user!.id });
  res.json(p?.preferences ?? null);
});

r.patch('/preferences', async (req, res) => {
  const b = Prefs.parse(req.body);
  const set: Record<string, unknown> = { updatedAt: new Date() };

  if (b.theme !== undefined) set['preferences.theme'] = b.theme;
  if (b.language !== undefined) set['preferences.language'] = b.language;

  if (b.notifications) {
    for (const [key, value] of Object.entries(b.notifications)) {
      set[`preferences.notifications.${key}`] = value;
    }
  }

  if (b.privacy) {
    for (const [key, value] of Object.entries(b.privacy)) {
      if (key === 'location_consent') {
        set['preferences.privacy.locationConsent'] = value;
      }
    }
  }

  await profiles().updateOne(
    { userId: req.user!.id },
    { $set: set }
  );

  const updated = await profiles().findOne({ userId: req.user!.id });
  res.json(updated?.preferences ?? null);
});

r.get('/login-history', async (req, res) => {
  const p = pageQ.parse(req.query);
  const uid = req.user!.id;

  const total = await history().countDocuments({ userId: uid });
  const items = await history().find(
    { userId: uid },
    {
      projection: {
        id: 1,
        success: 1,
        failureReason: 1,
        ip: 1,
        deviceInfo: 1,
        userAgent: 1,
        approxLocation: 1,
        createdAt: 1,
      },
    }
  ).sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray();

  res.json(paged(items.map((l: any) => ({
    id: l.id,
    success: l.success,
    failure_reason: l.failureReason,
    ip: l.ip,
    device_info: l.deviceInfo,
    user_agent: l.userAgent,
    approx_location: l.approxLocation,
    created_at: l.createdAt,
  })), total, p));
});

r.get('/sessions', async (req, res) => {
  const uid = req.user!.id;
  const sid = req.user!.sid;

  const items = await sessions().find({
    userId: uid,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  }).sort({ lastSeenAt: -1 }).toArray();

  res.json({
    items: items.map((s: any) => ({
      id: s.id,
      device_info: s.deviceInfo,
      user_agent: s.userAgent,
      ip: s.ip,
      created_at: s.createdAt,
      last_seen_at: s.lastSeenAt,
      current: s.id === sid,
    })),
  });
});

r.delete('/sessions/:sid', async (req, res) => {
  const sid = String(req.params.sid).replace(/[^0-9a-f-]/gi, '');

  const row = await sessions().findOne({
    id: sid,
    userId: req.user!.id,
  });

  if (!row) throw notFound('Session not found');

  await revokeSession(row.id);
  res.json({ ok: true });
});

r.post('/heartbeat', async (req, res) => {
  const { seconds } = z.object({
    seconds: z.number().int().min(1).max(120),
  }).parse(req.body);

  await touchActivity(req.user!.id, req.user!.sid, seconds);
  res.json({ ok: true });
});

export async function anonymizeUser(userId: number, status: 'deleted' = 'deleted') {
  await withMongoTransaction(async (session) => {
    const now = new Date();

    await users().updateOne(
      { id: userId, deletedAt: null },
      {
        $set: {
          status,
          deletedAt: now,
          username: `deleted_${userId}`,
          usernameLower: `deleted_${userId}`,
          email: null,
          emailLower: null,
          mobile: null,
          emailVerifiedAt: null,
          mobileVerifiedAt: null,
          passwordHash: '!',
          updatedAt: now,
        },
      },
      { session }
    );

    await profiles().updateOne(
      { userId },
      { $set: { fullName: null, avatarUrl: null, updatedAt: now } },
      { session }
    );

    await sessions().updateMany(
      { userId, revokedAt: null },
      { $set: { revokedAt: now } },
      { session }
    );

    await collection('otp_codes').deleteMany({ userId }, { session });
  });
}

r.delete('/', async (req, res) => {
  const { password } = z.object({
    password: z.string().min(1),
  }).parse(req.body);

  const u = await users().findOne({ id: req.user!.id, deletedAt: null });

  if (!u || !(await verifyPassword(password, u.passwordHash))) {
    throw forbidden('Password is incorrect', 'WRONG_PASSWORD');
  }

  await anonymizeUser(req.user!.id);
  res.json({ ok: true });
});

// Bank / UPI ownership verification.
// This records consent and a verification request only.
// It does NOT verify ownership or call a payment provider.

r.get('/bank-verification', async (req, res) => {
  const userId = req.user!.id;

  const latest = await bankVerificationRequests().findOne(
    { userId },
    { sort: { createdAt: -1 } }
  );

  res.json({
    verified: false,
    status: latest?.status ?? 'not_started',
    method: latest?.method ?? null,
    requested_at: latest?.createdAt ?? null,
    message: latest
      ? 'Verification provider setup is pending. Your account is not verified yet.'
      : 'No verification request has been submitted.',
  });
});

r.post('/bank-verification/request', async (req, res) => {
  const body = z.object({
    method: z.enum(['bank_account', 'upi']),
    consent: z.literal(true),
  }).strict().parse(req.body);

  const userId = req.user!.id;

  const user = await users().findOne({
    id: userId,
    deletedAt: null,
  });

  if (!user) throw notFound('User not found');

  const latest = await bankVerificationRequests().findOne(
    { userId },
    { sort: { createdAt: -1 } }
  );

  // Avoid creating duplicate requests while setup is pending.
  if (
    latest &&
    latest.status === 'provider_setup_required' &&
    latest.method === body.method
  ) {
    return res.json({
      ok: true,
      verified: false,
      status: latest.status,
      message: 'Your request is already recorded. Verification is not active yet.',
    });
  }

  const now = new Date();

  const request = {
    id: `BV-${userId}-${now.getTime()}`,
    userId,
    method: body.method,
    status: 'provider_setup_required',
    provider: null,
    verified: false,
    consent: true,
    consentTextVersion: 'bank-verification-consent-v1',
    consentAt: now,
    createdAt: now,
    updatedAt: now,
  };

  await bankVerificationRequests().insertOne(request);

  res.status(201).json({
    ok: true,
    verified: false,
    status: request.status,
    method: request.method,
    requested_at: request.createdAt,
    message: 'Request recorded. Provider approval and integration are still pending.',
  });
});

export default r;
