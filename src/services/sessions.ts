import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { collection, withMongoTransaction } from '../db/mongo.js';
import type { UserSession } from '../models/types.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { clientIp, deviceOf } from '../lib/http.js';
import { HttpError, unauthorized } from '../lib/errors.js';

type Subject = { kind: 'user' | 'admin'; id: number };
type StoredSession = UserSession & { _id?: unknown };

const cfg = (kind: 'user' | 'admin') =>
  kind === 'user'
    ? { secret: env.JWT_USER_SECRET, days: env.USER_REFRESH_DAYS }
    : { secret: env.JWT_ADMIN_SECRET, days: env.ADMIN_REFRESH_DAYS };

const accessToken = (s: Subject, sid: string, secret: string) =>
  jwt.sign({ sid }, secret, {
    subject: String(s.id),
    audience: s.kind,
    issuer: 'points-platform',
    expiresIn: env.ACCESS_TTL_SECONDS,
  });

/** Create one session per device and return access/refresh token pair. */
export async function createSession(
  subject: Subject,
  req: Request,
  deviceHint?: string
) {
  const c = cfg(subject.kind);
  const secret = randomToken(32);
  const now = new Date();
  const sid = crypto.randomUUID();

  const row: UserSession = {
    id: sid,
    userId: subject.kind === 'user' ? subject.id : null,
    adminId: subject.kind === 'admin' ? subject.id : null,
    refreshHash: sha256(secret),
    prevRefreshHash: null,
    deviceInfo: deviceOf(req, deviceHint),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
    ip: clientIp(req),
    usageSeconds: 0,
    createdAt: now,
    lastSeenAt: now,
    expiresAt: new Date(now.getTime() + c.days * 86400_000),
    revokedAt: null,
  };

  await collection<StoredSession>('user_sessions').insertOne(row as StoredSession);

  return {
    accessToken: accessToken(subject, sid, c.secret),
    refreshToken: `${sid}.${secret}`,
    expiresIn: env.ACCESS_TTL_SECONDS,
    sessionId: sid,
  };
}

/**
 * Rotates a refresh token.
 * Reuse of a previously rotated token revokes the entire session.
 */
export async function rotateSession(
  kind: 'user' | 'admin',
  refreshToken: string
) {
  const c = cfg(kind);
  const [sid, secret] = String(refreshToken).split('.');

  if (!sid || !secret || !/^[0-9a-f-]{36}$/i.test(sid)) {
    throw unauthorized('Invalid refresh token', 'REFRESH_INVALID');
  }

  const presented = sha256(secret);

  // Reuse detection needs to commit revocation and then return an error.
  const initial = await collection<StoredSession>('user_sessions').findOne({
    id: sid,
    ...(kind === 'user' ? { userId: { $ne: null } } : { adminId: { $ne: null } }),
  });

  if (!initial || initial.revokedAt || initial.expiresAt < new Date()) {
    throw unauthorized('Session expired, please sign in again', 'REFRESH_INVALID');
  }

  if (initial.prevRefreshHash === presented) {
    await collection<StoredSession>('user_sessions').updateOne(
      { id: sid, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    throw unauthorized('Refresh token reuse detected; session revoked', 'REFRESH_REUSED');
  }

  if (initial.refreshHash !== presented) {
    throw unauthorized('Invalid refresh token', 'REFRESH_INVALID');
  }

  const subjectId = kind === 'user' ? initial.userId! : initial.adminId!;
  const next = randomToken(32);
  const now = new Date();

  return withMongoTransaction(async (session) => {
    const current = await collection<StoredSession>('user_sessions').findOne(
      {
        id: sid,
        refreshHash: presented,
        revokedAt: null,
        expiresAt: { $gt: now },
      },
      { session }
    );

    if (!current) {
      throw unauthorized('Refresh token invalid or already rotated', 'REFRESH_INVALID');
    }

    const account = kind === 'user'
      ? await collection('users').findOne({ id: subjectId }, { session, projection: { status: 1 } })
      : await collection('admins').findOne({ id: subjectId }, { session, projection: { status: 1 } });

    if (!account || account.status !== 'active') {
      throw new HttpError(403, 'ACCOUNT_INACTIVE', 'Account is not active');
    }

    const updated = await collection<StoredSession>('user_sessions').updateOne(
      { id: sid, refreshHash: presented, revokedAt: null },
      {
        $set: {
          prevRefreshHash: current.refreshHash,
          refreshHash: sha256(next),
          lastSeenAt: now,
          expiresAt: new Date(now.getTime() + c.days * 86400_000),
        },
      },
      { session }
    );

    if (updated.modifiedCount !== 1) {
      throw unauthorized('Refresh token invalid or already rotated', 'REFRESH_INVALID');
    }

    return {
      subjectId,
      accessToken: accessToken({ kind, id: subjectId }, sid, c.secret),
      refreshToken: `${sid}.${next}`,
      expiresIn: env.ACCESS_TTL_SECONDS,
    };
  });
}

export async function revokeSession(sid: string) {
  return collection<StoredSession>('user_sessions').updateOne(
    { id: sid, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );
}

export async function revokeAll(
  kind: 'user' | 'admin',
  id: number,
  exceptSid?: string
) {
  return collection<StoredSession>('user_sessions').updateMany(
    {
      ...(kind === 'user' ? { userId: id } : { adminId: id }),
      revokedAt: null,
      ...(exceptSid ? { id: { $ne: exceptSid } } : {}),
    },
    { $set: { revokedAt: new Date() } }
  );
}

export async function touchActivity(
  userId: number,
  sid?: string,
  seconds = 0
) {
  const now = new Date();

  // Use configured timezone to derive the activity-day key.
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: env.APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

  await collection('user_activity_days').updateOne(
    { userId, day },
    {
      $inc: { seconds, events: 1 },
      $set: { lastSeenAt: now },
      $setOnInsert: { userId, day },
    },
    { upsert: true }
  );

  await collection('users').updateOne(
    { id: userId },
    { $set: { lastActiveAt: now } }
  );

  if (sid) {
    await collection<StoredSession>('user_sessions').updateOne(
      { id: sid },
      {
        $set: { lastSeenAt: now },
        $inc: { usageSeconds: seconds },
      }
    );
  }
}
