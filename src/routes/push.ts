import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import { collection, nextId } from '../db/mongo.js';
import { sendWelcome, type PushDevice } from '../services/push.js';

/**
 * Public route: the app registers its push token here – even before the user has signed up.
 * If a valid user token is sent, the phone is linked to that user (so result alerts reach them).
 */
const r = Router();

async function userIdFromBearer(authorization?: string): Promise<number | null> {
  try {
    if (!authorization?.startsWith('Bearer ')) return null;
    const p: any = jwt.verify(authorization.slice(7), env.JWT_USER_SECRET, { audience: 'user', issuer: 'points-platform', ignoreExpiration: true }); // the session row below proves the user is still signed in
    const userId = Number(p.sub);
    if (!p.sid || !Number.isSafeInteger(userId)) return null;
    const [session, user] = await Promise.all([
      collection('user_sessions').findOne({ id: p.sid, userId, revokedAt: null, expiresAt: { $gt: new Date() } }),
      collection('users').findOne({ id: userId, deletedAt: null, status: 'active' }),
    ]);
    return session && user ? userId : null;
  } catch { return null; }
}

/** One phone = one record: if the same token somehow has several records, keep the oldest and drop the rest. */
async function dedupeByToken(token: string) {
  const docs = await collection('push_devices').find({ token }, { projection: { id: 1 } }).sort({ id: 1 }).toArray();
  if (docs.length > 1) await collection('push_devices').deleteMany({ token, id: { $ne: docs[0].id } });
}

r.post('/devices', async (req, res) => {
  const b = z.object({
    deviceId: z.string().trim().min(8).max(100),
    token: z.string().trim().min(10).max(4096),
    provider: z.enum(['fcm', 'expo']),
    platform: z.enum(['android', 'ios']),
    appVersion: z.string().trim().max(40).optional(),
    /** false = the app is signed out on this phone */
    loggedIn: z.boolean().default(false),
  }).parse(req.body);

  const devices = collection('push_devices');
  const now = new Date();
  const authedUser = b.loggedIn ? await userIdFromBearer(req.headers.authorization) : null;

  const existing: any = await devices.findOne({ deviceId: b.deviceId });
  // signed out -> unlink. signed in with a valid token -> link. signed in but token expired -> keep what we had.
  const userId = !b.loggedIn ? null : authedUser ?? existing?.userId ?? null;

  if (existing) {
    await devices.updateOne({ deviceId: b.deviceId }, { $set: { token: b.token, provider: b.provider, platform: b.platform, appVersion: b.appVersion ?? existing.appVersion ?? null, userId, invalidAt: null, lastSeenAt: now, updatedAt: now } });
  } else {
    await devices.insertOne({
      id: await nextId('push_devices'), deviceId: b.deviceId, token: b.token, provider: b.provider, platform: b.platform,
      appVersion: b.appVersion ?? null, userId, invalidAt: null, welcomeSentAt: null, createdAt: now, updatedAt: now, lastSeenAt: now,
    });
  }

  await dedupeByToken(b.token);
  res.json({ ok: true });

  // first time this phone is seen -> welcome notification (claimed atomically so it can never be sent twice)
  const claimed: any = await devices.findOneAndUpdate({ deviceId: b.deviceId, welcomeSentAt: null }, { $set: { welcomeSentAt: now } }, { returnDocument: 'after' });
  if (claimed) {
    const d: PushDevice = { id: claimed.id, deviceId: claimed.deviceId, token: claimed.token, provider: claimed.provider, platform: claimed.platform, userId: claimed.userId ?? null };
    void sendWelcome(d).catch((e) => console.error('[push] welcome error', e));
  }
});

export default r;