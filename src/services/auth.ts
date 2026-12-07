// import type { Request } from 'express';
// import jwt from 'jsonwebtoken';
// import { z } from 'zod';
// import { env } from '../config/env.js';
// import { collection, nextId, withMongoTransaction } from '../db/mongo.js';
// import type { User, UserProfile, Admin, LoginHistory } from '../models/types.js';
// import { DUMMY_HASH, hashPassword, verifyPassword, sha256 } from '../lib/crypto.js';
// import { conflict, HttpError, unauthorized } from '../lib/errors.js';
// import { emitActivity } from '../lib/events.js';
// import { clientIp, deviceOf, plainText } from '../lib/http.js';
// import { channelOf, consumeOtp, maskTarget, normalizeTarget, sendOtp } from './otp.js';
// import { applyPoints } from './points.js';
// import { createSession, touchActivity } from './sessions.js';
// import { getSettings } from './settings.js';

// type StoredUser = User & import('mongodb').Document;
// type StoredAdmin = Admin & import('mongodb').Document;
// type StoredProfile = UserProfile & import('mongodb').Document;

// export const mobileSchema = z.string().trim().regex(/^\+[1-9]\d{7,14}$/, 'Use international format, e.g. +919876543210');
// export const emailSchema = z.email().max(254).transform((s) => s.toLowerCase());
// export const usernameSchema = z.string().trim().regex(/^[A-Za-z0-9_]{3,20}$/, '3-20 letters, numbers or underscores');
// export const passwordSchema = z.string().min(8).max(128)
//   .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), 'Password must contain a letter and a number');

// export async function assertPasswordPolicy(pw: string) {
//   const min = (await getSettings()).min_password_length;
//   if (pw.length < min) throw new HttpError(400, 'WEAK_PASSWORD', `Password must be at least ${min} characters`);
// }

// export const SignupBody = z.object({
//   username: usernameSchema,
//   email: emailSchema.optional(),
//   mobile: mobileSchema.optional(),
//   password: passwordSchema,
//   fullName: plainText(1, 80).optional(),
// }).refine((b) => b.email || b.mobile, {
//   message: 'Provide an email address or a mobile number',
// });

// const defaultPreferences = {
//   theme: 'system',
//   language: 'en',
//   notifications: {
//     announcements: true,
//     points: true,
//     results: true,
//   },
//   privacy: {
//     locationConsent: false,
//   },
// };

// export async function signup(b: z.infer<typeof SignupBody>) {
//   await assertPasswordPolicy(b.password);
//   const hash = await hashPassword(b.password);
//   const now = new Date();
//   const userId = await nextId('users');

//   const user: User = {
//     id: userId,
//     username: b.username,
//     usernameLower: b.username.toLowerCase(),
//     email: b.email ?? null,
//     emailLower: b.email?.toLowerCase() ?? null,
//     mobile: b.mobile ?? null,
//     emailVerifiedAt: null,
//     mobileVerifiedAt: null,
//     passwordHash: hash,
//     status: 'pending',
//     statusReason: null,
//     failedLogins: 0,
//     lockedUntil: null,
//     lastLoginAt: null,
//     lastActiveAt: null,
//     createdAt: now,
//     updatedAt: now,
//     deletedAt: null,
//   };

//   const profile: UserProfile = {
//     userId,
//     fullName: b.fullName ?? null,
//     avatarUrl: null,
//     preferences: defaultPreferences,
//     createdAt: now,
//     updatedAt: now,
//   };

//   try {
//     await withMongoTransaction(async (session) => {
//       await collection<StoredUser>('users').insertOne(user as StoredUser, { session });
//       await collection<StoredProfile>('user_profiles').insertOne(profile as StoredProfile, { session });
//       await collection('virtual_points_accounts').insertOne(
//         { userId, balance: 0, updatedAt: now },
//         { session }
//       );
//     });
//   } catch (e) {
//     if ((e as { code?: number })?.code === 11000) {
//       throw conflict('That username, email or mobile number is already registered', 'ALREADY_REGISTERED');
//     }
//     throw e;
//   }

//   // Send OTPs only after the account transaction commits.
//   // Send signup OTP only to the user's mobile number.
//   if (!user.mobile) {
//     throw new HttpError(
//       400,
//       'MOBILE_REQUIRED',
//       'A mobile number is required for verification'
//     );
//   }

//   await sendOtp(userId, user.mobile, 'verify_signup');
//   emitActivity('user.registered');

// return {
//   userId,
//   verificationSentTo: [
//     {
//       channel: 'sms',
//       target: maskTarget(user.mobile!),
//     },
//   ],
// };
// }

// export async function findUserByIdentifier(identifier: string) {
//   const target = normalizeTarget(identifier);
//   return collection<StoredUser>('users').findOne({
//     deletedAt: null,
//     $or: [
//       { emailLower: target.toLowerCase() },
//       { mobile: target },
//     ],
//   });
// }

// /** Verify signup OTP, activate the account, and award the signup bonus exactly once. */
// export async function verifySignup(identifier: string, code: string) {
//   const target = normalizeTarget(identifier);
//   const otp = await consumeOtp(target, 'verify_signup', code);

//   if (!otp.userId) {
//     throw new HttpError(400, 'OTP_INVALID', 'The code is incorrect or has expired');
//   }

//   const userId = otp.userId;
//   const now = new Date();
//   const verifiedField = channelOf(target) === 'email' ? 'emailVerifiedAt' : 'mobileVerifiedAt';

//   return withMongoTransaction(async (session) => {
//     const user = await collection<StoredUser>('users').findOne(
//       { id: userId, deletedAt: null },
//       { session }
//     );

//     if (!user) {
//       throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');
//     }

//     await collection<StoredUser>('users').updateOne(
//       { id: userId },
//       {
//         $set: {
//           [verifiedField]: now,
//           status: user.status === 'pending' ? 'active' : user.status,
//           updatedAt: now,
//         },
//       },
//       { session }
//     );

//     const settings = await getSettings();
//     const bonus = settings.signup_bonus_points;

//     const alreadyGranted = await collection('virtual_points_ledger').findOne(
//       { userId, kind: 'signup_bonus' },
//       { session, projection: { id: 1 } }
//     );

//     if (bonus > 0 && !alreadyGranted && user.status === 'pending') {
//       await applyPoints(session, {
//         userId,
//         kind: 'signup_bonus',
//         amount: bonus,
//         reason: 'Welcome bonus',
//       });
//     }

//     return userId;
//   });
// }

// export async function recordLogin(
//   req: Request,
//   o: {
//     userId?: number;
//     adminId?: number;
//     identifier: string;
//     success: boolean;
//     reason?: string;
//     deviceHint?: string;
//     consent?: boolean;
//   }
// ) {
//   const country = o.consent ? (req.headers['cf-ipcountry'] as string | undefined) : undefined;

//   const row: LoginHistory = {
//     id: await nextId('login_history'),
//     userId: o.userId ?? null,
//     adminId: o.adminId ?? null,
//     identifier: o.identifier.slice(0, 254),
//     success: o.success,
//     failureReason: o.reason ?? null,
//     ip: clientIp(req),
//     userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
//     deviceInfo: deviceOf(req, o.deviceHint),
//     approxLocation: country?.slice(0, 2) ?? null,
//     createdAt: new Date(),
//   };

//   await collection<LoginHistory & import('mongodb').Document>('login_history').insertOne(row);
// }

// async function failAttempt(kind: 'users' | 'admins', id: number) {
//   const s = await getSettings();
//   const lockUntil = new Date(Date.now() + s.lockout_minutes * 60_000);
//   const col = collection<StoredUser | StoredAdmin>(kind);

//   await col.updateOne(
//     { id } as any,
//     [
//       {
//         $set: {
//           failedLogins: { $add: [{ $ifNull: ['$failedLogins', 0] }, 1] },
//         },
//       },
//       {
//         $set: {
//           lockedUntil: {
//             $cond: [
//               { $gte: ['$failedLogins', s.max_login_attempts] },
//               lockUntil,
//               '$lockedUntil',
//             ],
//           },
//           failedLogins: {
//             $cond: [
//               { $gte: ['$failedLogins', s.max_login_attempts] },
//               0,
//               '$failedLogins',
//             ],
//           },
//         },
//       },
//     ] as any
//   );
// }

// export async function loginUser(req: Request, identifier: string, password: string, deviceHint?: string) {
//   const u = await findUserByIdentifier(identifier);
//   const ok = await verifyPassword(password, u?.passwordHash ?? DUMMY_HASH);

//   const fail = async (
//     reason: string,
//     status = 401,
//     code = 'INVALID_CREDENTIALS',
//     msg = 'Incorrect email/mobile or password'
//   ): Promise<never> => {
//     await recordLogin(req, {
//       userId: u?.id,
//       identifier,
//       success: false,
//       reason,
//       deviceHint,
//     });
//     throw new HttpError(status, code, msg);
//   };

//   if (!u) return fail('unknown_user');

//   if (u.lockedUntil && new Date(u.lockedUntil) > new Date()) {
//     return fail('locked', 429, 'ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
//   }

//   if (!ok) {
//     await failAttempt('users', u.id);
//     return fail('bad_password');
//   }

//   if (u.status === 'pending') {
//     return fail('not_verified', 403, 'NOT_VERIFIED', 'Please verify your email or mobile number first');
//   }

//   if (u.status === 'suspended' || u.status === 'blocked') {
//     return fail(u.status, 403, `ACCOUNT_${u.status.toUpperCase()}`, `Your account is ${u.status}. Contact support.`);
//   }

//   if (u.status !== 'active') return fail('inactive');

//   await collection<StoredUser>('users').updateOne(
//     { id: u.id },
//     { $set: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date(), updatedAt: new Date() } }
//   );

//   const prefs = await collection<StoredProfile>('user_profiles').findOne(
//     { userId: u.id },
//     { projection: { preferences: 1 } }
//   );

//   await recordLogin(req, {
//     userId: u.id,
//     identifier,
//     success: true,
//     deviceHint,
//     consent: prefs?.preferences?.privacy?.locationConsent === true,
//   });

//   const session = await createSession({ kind: 'user', id: u.id }, req, deviceHint);
//   await touchActivity(u.id, session.sessionId);
//   emitActivity('login');

//   return { user: { id: u.id, username: u.username }, ...session };
// }

// export async function issueSessionForUser(req: Request, userId: number, deviceHint?: string) {
//   const u = await collection<StoredUser>('users').findOne(
//     { id: userId, deletedAt: null },
//     { projection: { id: 1, username: 1 } }
//   );

//   if (!u) throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');

//   await recordLogin(req, { userId, identifier: u.username, success: true, deviceHint });
//   await collection<StoredUser>('users').updateOne(
//     { id: userId },
//     { $set: { lastLoginAt: new Date(), updatedAt: new Date() } }
//   );

//   const s = await createSession({ kind: 'user', id: userId }, req, deviceHint);
//   await touchActivity(userId, s.sessionId);

//   return { user: u, ...s };
// }

// export async function loginAdmin(req: Request, email: string, password: string) {
//   const a = await collection<StoredAdmin>('admins').findOne({
//     emailLower: email.toLowerCase(),
//     deletedAt: null,
//   });

//   const ok = await verifyPassword(password, a?.passwordHash ?? DUMMY_HASH);

//   const fail = async (
//     reason: string,
//     status = 401,
//     code = 'INVALID_CREDENTIALS',
//     msg = 'Incorrect email or password'
//   ): Promise<never> => {
//     await recordLogin(req, { adminId: a?.id, identifier: email, success: false, reason });
//     throw new HttpError(status, code, msg);
//   };

//   if (!a) return fail('unknown_admin');

//   if (a.lockedUntil && new Date(a.lockedUntil) > new Date()) {
//     return fail('locked', 429, 'ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
//   }

//   if (!ok) {
//     await failAttempt('admins', a.id);
//     return fail('bad_password');
//   }

//   if (a.status !== 'active') {
//     return fail(a.status, 403, 'ADMIN_INACTIVE', 'This admin account is not active');
//   }

//   await collection<StoredAdmin>('admins').updateOne(
//     { id: a.id },
//     { $set: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date(), updatedAt: new Date() } }
//   );

//   const role = await collection('admin_roles').findOne({ id: a.roleId });
//   const permissions = await collection('admin_permissions').find({ roleId: a.roleId }).toArray();

//   await recordLogin(req, { adminId: a.id, identifier: email, success: true });

//   const s = await createSession({ kind: 'admin', id: a.id }, req);

//   return {
//     admin: {
//       id: a.id,
//       name: a.name,
//       email: a.email,
//       role: role?.name ?? 'unknown',
//       mustChangePassword: a.mustChangePassword,
//     },
//     ...s,
//   };
// }

// /** Reset tokens are bound to the current password hash. */
// export const resetToken = (userId: number, passwordHash: string) =>
//   jwt.sign(
//     { ph: sha256(passwordHash).slice(0, 16) },
//     env.JWT_USER_SECRET,
//     {
//       subject: String(userId),
//       audience: 'reset',
//       issuer: 'points-platform',
//       expiresIn: 600,
//     }
//   );

// export function readResetToken(t: string): { userId: number; ph: string } {
//   try {
//     const p: any = jwt.verify(t, env.JWT_USER_SECRET, {
//       audience: 'reset',
//       issuer: 'points-platform',
//     });
//     return { userId: Number(p.sub), ph: p.ph };
//   } catch {
//     throw unauthorized('Reset link has expired, start again', 'RESET_TOKEN_INVALID');
//   }
// }





















import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import { collection, nextId, withMongoTransaction } from '../db/mongo.js';
import type { User, UserProfile, Admin, LoginHistory } from '../models/types.js';
import { DUMMY_HASH, hashPassword, verifyPassword, sha256 } from '../lib/crypto.js';
import { conflict, HttpError, unauthorized } from '../lib/errors.js';
import { emitActivity } from '../lib/events.js';
import { clientIp, deviceOf, plainText } from '../lib/http.js';
import { channelOf, consumeOtp, maskTarget, normalizeTarget, sendOtp } from './otp.js';
import { applyPoints } from './points.js';
import { createSession, touchActivity } from './sessions.js';
import { getSettings } from './settings.js';
import { ensureReferralCode, attributeReferral } from './referrals.js';

type StoredUser = User & import('mongodb').Document;
type StoredAdmin = Admin & import('mongodb').Document;
type StoredProfile = UserProfile & import('mongodb').Document;

export const mobileSchema = z.string().trim().regex(/^\+[1-9]\d{7,14}$/, 'Use international format, e.g. +919876543210');
export const emailSchema = z.email().max(254).transform((s) => s.toLowerCase());
export const usernameSchema = z.string().trim().regex(/^[A-Za-z0-9_]{3,20}$/, '3-20 letters, numbers or underscores');
export const passwordSchema = z.string().min(8).max(128)
  .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), 'Password must contain a letter and a number');

export async function assertPasswordPolicy(pw: string) {
  const min = (await getSettings()).min_password_length;
  if (pw.length < min) throw new HttpError(400, 'WEAK_PASSWORD', `Password must be at least ${min} characters`);
}

export const SignupBody = z.object({
  username: usernameSchema,
  email: emailSchema.optional(),
  mobile: mobileSchema.optional(),
  password: passwordSchema,
  fullName: plainText(1, 80).optional(),
  referralCode: z.string().trim().min(3).max(32).optional(),
}).refine((b) => b.email || b.mobile, {
  message: 'Provide an email address or a mobile number',
});

const defaultPreferences = {
  theme: 'system',
  language: 'en',
  notifications: {
    announcements: true,
    points: true,
    results: true,
  },
  privacy: {
    locationConsent: false,
  },
};

export async function signup(b: z.infer<typeof SignupBody>) {
  await assertPasswordPolicy(b.password);
  const hash = await hashPassword(b.password);
  const now = new Date();
  const userId = await nextId('users');

  const user: User = {
    id: userId,
    username: b.username,
    usernameLower: b.username.toLowerCase(),
    email: b.email ?? null,
    emailLower: b.email?.toLowerCase() ?? null,
    mobile: b.mobile ?? null,
    emailVerifiedAt: null,
    mobileVerifiedAt: null,
    passwordHash: hash,
    status: 'pending',
    statusReason: null,
    failedLogins: 0,
    lockedUntil: null,
    lastLoginAt: null,
    lastActiveAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };

  const profile: UserProfile = {
    userId,
    fullName: b.fullName ?? null,
    avatarUrl: null,
    preferences: defaultPreferences,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await withMongoTransaction(async (session) => {
      await collection<StoredUser>('users').insertOne(user as StoredUser, { session });
      await collection<StoredProfile>('user_profiles').insertOne(profile as StoredProfile, { session });
      await collection('virtual_points_accounts').insertOne(
        { userId, balance: 0, updatedAt: now },
        { session }
      );
    });
  } catch (e) {
    if ((e as { code?: number })?.code === 11000) {
      throw conflict('That username, email or mobile number is already registered', 'ALREADY_REGISTERED');
    }
    throw e;
  }

  // Create this user's referral profile and code.
  await ensureReferralCode(userId);

  // Attach the new signup to the referring user, if a code was supplied.
  if (b.referralCode) {
    await attributeReferral(userId, b.referralCode.trim().toUpperCase());
  }

  // Send signup OTP only to the user's mobile number.
  if (!user.mobile) {
    throw new HttpError(
      400,
      'MOBILE_REQUIRED',
      'A mobile number is required for verification'
    );
  }

  await sendOtp(userId, user.mobile, 'verify_signup');
  emitActivity('user.registered');

  return {
    userId,
    verificationSentTo: [
      {
        channel: 'sms',
        target: maskTarget(user.mobile!),
      },
    ],
  };
}

export async function findUserByIdentifier(identifier: string) {
  const target = normalizeTarget(identifier);
  return collection<StoredUser>('users').findOne({
    deletedAt: null,
    $or: [
      { emailLower: target.toLowerCase() },
      { mobile: target },
    ],
  });
}

/** Verify signup OTP, activate the account, and award the signup bonus exactly once. */
export async function verifySignup(identifier: string, code: string) {
  const target = normalizeTarget(identifier);
  const otp = await consumeOtp(target, 'verify_signup', code);

  if (!otp.userId) {
    throw new HttpError(400, 'OTP_INVALID', 'The code is incorrect or has expired');
  }

  const userId = otp.userId;
  const now = new Date();
  const verifiedField = channelOf(target) === 'email' ? 'emailVerifiedAt' : 'mobileVerifiedAt';

  return withMongoTransaction(async (session) => {
    const user = await collection<StoredUser>('users').findOne(
      { id: userId, deletedAt: null },
      { session }
    );

    if (!user) {
      throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');
    }

    await collection<StoredUser>('users').updateOne(
      { id: userId },
      {
        $set: {
          [verifiedField]: now,
          status: user.status === 'pending' ? 'active' : user.status,
          updatedAt: now,
        },
      },
      { session }
    );

    const settings = await getSettings();
    const bonus = settings.signup_bonus_points;

    const alreadyGranted = await collection('virtual_points_ledger').findOne(
      { userId, kind: 'signup_bonus' },
      { session, projection: { id: 1 } }
    );

    if (bonus > 0 && !alreadyGranted && user.status === 'pending') {
      await applyPoints(session, {
        userId,
        kind: 'signup_bonus',
        amount: bonus,
        reason: 'Welcome bonus',
      });
    }

    return userId;
  });
}

export async function recordLogin(
  req: Request,
  o: {
    userId?: number;
    adminId?: number;
    identifier: string;
    success: boolean;
    reason?: string;
    deviceHint?: string;
    consent?: boolean;
  }
) {
  const country = o.consent ? (req.headers['cf-ipcountry'] as string | undefined) : undefined;

  const row: LoginHistory = {
    id: await nextId('login_history'),
    userId: o.userId ?? null,
    adminId: o.adminId ?? null,
    identifier: o.identifier.slice(0, 254),
    success: o.success,
    failureReason: o.reason ?? null,
    ip: clientIp(req),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
    deviceInfo: deviceOf(req, o.deviceHint),
    approxLocation: country?.slice(0, 2) ?? null,
    createdAt: new Date(),
  };

  await collection<LoginHistory & import('mongodb').Document>('login_history').insertOne(row);
}

async function failAttempt(kind: 'users' | 'admins', id: number) {
  const s = await getSettings();
  const lockUntil = new Date(Date.now() + s.lockout_minutes * 60_000);
  const col = collection<StoredUser | StoredAdmin>(kind);

  await col.updateOne(
    { id } as any,
    [
      {
        $set: {
          failedLogins: { $add: [{ $ifNull: ['$failedLogins', 0] }, 1] },
        },
      },
      {
        $set: {
          lockedUntil: {
            $cond: [
              { $gte: ['$failedLogins', s.max_login_attempts] },
              lockUntil,
              '$lockedUntil',
            ],
          },
          failedLogins: {
            $cond: [
              { $gte: ['$failedLogins', s.max_login_attempts] },
              0,
              '$failedLogins',
            ],
          },
        },
      },
    ] as any
  );
}

export async function loginUser(req: Request, identifier: string, password: string, deviceHint?: string) {
  const u = await findUserByIdentifier(identifier);
  const ok = await verifyPassword(password, u?.passwordHash ?? DUMMY_HASH);

  const fail = async (
    reason: string,
    status = 401,
    code = 'INVALID_CREDENTIALS',
    msg = 'Incorrect email/mobile or password'
  ): Promise<never> => {
    await recordLogin(req, {
      userId: u?.id,
      identifier,
      success: false,
      reason,
      deviceHint,
    });
    throw new HttpError(status, code, msg);
  };

  if (!u) return fail('unknown_user');

  if (u.lockedUntil && new Date(u.lockedUntil) > new Date()) {
    return fail('locked', 429, 'ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
  }

  if (!ok) {
    await failAttempt('users', u.id);
    return fail('bad_password');
  }

  if (u.status === 'pending') {
    return fail('not_verified', 403, 'NOT_VERIFIED', 'Please verify your email or mobile number first');
  }

  if (u.status === 'suspended' || u.status === 'blocked') {
    return fail(u.status, 403, `ACCOUNT_${u.status.toUpperCase()}`, `Your account is ${u.status}. Contact support.`);
  }

  if (u.status !== 'active') return fail('inactive');

  await collection<StoredUser>('users').updateOne(
    { id: u.id },
    { $set: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date(), updatedAt: new Date() } }
  );

  const prefs = await collection<StoredProfile>('user_profiles').findOne(
    { userId: u.id },
    { projection: { preferences: 1 } }
  );

  await recordLogin(req, {
    userId: u.id,
    identifier,
    success: true,
    deviceHint,
    consent: prefs?.preferences?.privacy?.locationConsent === true,
  });

  const session = await createSession({ kind: 'user', id: u.id }, req, deviceHint);
  await touchActivity(u.id, session.sessionId);
  emitActivity('login');

  return { user: { id: u.id, username: u.username }, ...session };
}

export async function issueSessionForUser(req: Request, userId: number, deviceHint?: string) {
  const u = await collection<StoredUser>('users').findOne(
    { id: userId, deletedAt: null },
    { projection: { id: 1, username: 1 } }
  );

  if (!u) throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');

  await recordLogin(req, { userId, identifier: u.username, success: true, deviceHint });
  await collection<StoredUser>('users').updateOne(
    { id: userId },
    { $set: { lastLoginAt: new Date(), updatedAt: new Date() } }
  );

  const s = await createSession({ kind: 'user', id: userId }, req, deviceHint);
  await touchActivity(userId, s.sessionId);

  return { user: u, ...s };
}

export async function loginAdmin(req: Request, email: string, password: string) {
  const a = await collection<StoredAdmin>('admins').findOne({
    emailLower: email.toLowerCase(),
    deletedAt: null,
  });

  const ok = await verifyPassword(password, a?.passwordHash ?? DUMMY_HASH);

  const fail = async (
    reason: string,
    status = 401,
    code = 'INVALID_CREDENTIALS',
    msg = 'Incorrect email or password'
  ): Promise<never> => {
    await recordLogin(req, { adminId: a?.id, identifier: email, success: false, reason });
    throw new HttpError(status, code, msg);
  };

  if (!a) return fail('unknown_admin');

  if (a.lockedUntil && new Date(a.lockedUntil) > new Date()) {
    return fail('locked', 429, 'ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.');
  }

  if (!ok) {
    await failAttempt('admins', a.id);
    return fail('bad_password');
  }

  if (a.status !== 'active') {
    return fail(a.status, 403, 'ADMIN_INACTIVE', 'This admin account is not active');
  }

  await collection<StoredAdmin>('admins').updateOne(
    { id: a.id },
    { $set: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date(), updatedAt: new Date() } }
  );

  const role = await collection('admin_roles').findOne({ id: a.roleId });
  const permissions = await collection('admin_permissions').find({ roleId: a.roleId }).toArray();

  await recordLogin(req, { adminId: a.id, identifier: email, success: true });

  const s = await createSession({ kind: 'admin', id: a.id }, req);

  return {
    admin: {
      id: a.id,
      name: a.name,
      email: a.email,
      role: role?.name ?? 'unknown',
      mustChangePassword: a.mustChangePassword,
    },
    ...s,
  };
}

/** Reset tokens are bound to the current password hash. */
export const resetToken = (userId: number, passwordHash: string) =>
  jwt.sign(
    { ph: sha256(passwordHash).slice(0, 16) },
    env.JWT_USER_SECRET,
    {
      subject: String(userId),
      audience: 'reset',
      issuer: 'points-platform',
      expiresIn: 600,
    }
  );

export function readResetToken(t: string): { userId: number; ph: string } {
  try {
    const p: any = jwt.verify(t, env.JWT_USER_SECRET, {
      audience: 'reset',
      issuer: 'points-platform',
    });
    return { userId: Number(p.sub), ph: p.ph };
  } catch {
    throw unauthorized('Reset link has expired, start again', 'RESET_TOKEN_INVALID');
  }
}
