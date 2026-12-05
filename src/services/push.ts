/**
 * Mobile push notifications (the ones that appear in the phone's notification tray, like Flipkart's).
 *
 *  - Android devices register an FCM token  -> sent straight to Firebase Cloud Messaging (HTTP v1),
 *    so a big picture can be shown. No extra npm package needed (service-account JWT is signed with node:crypto).
 *  - iOS devices register an Expo push token -> sent through the Expo push service.
 *
 * These are NOT stored in the in-app "notifications" list – they only go to the phone's notification tray.
 *
 * Needed in .env (Android):   FCM_SERVICE_ACCOUNT_B64=<base64 of the Firebase service-account json>
 *   (or FCM_SERVICE_ACCOUNT_JSON=<raw json>  or  FCM_SERVICE_ACCOUNT_PATH=/path/file.json)
 */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { collection, nextId } from '../db/mongo.js';

/* ───────────────────────── types ───────────────────────── */

export interface PushPayload {
  title: string;
  body: string;
  imageUrl?: string | null;
  /** where the tap goes: home | games | wallet | history | settings | support | subscription | notifications | market:<id> */
  route?: string | null;
}

export interface PushDevice {
  id: number;
  deviceId: string;
  token: string;
  provider: 'fcm' | 'expo';
  platform: 'android' | 'ios';
  userId: number | null;
}

export interface DeliverResult { sent: number; failed: number; invalid: number; firstError: string | null }

export type Audience =
  | { type: 'all' }
  | { type: 'registered' }
  | { type: 'users'; userIds: number[] }
  | { type: 'market_bidders'; marketId: number };

export const ROUTE_RE = /^(home|games|wallet|history|settings|support|subscription|notifications|market:\d+)$/;
export const ROUTES = [
  { v: 'home', l: 'Home' },
  { v: 'games', l: 'Games' },
  { v: 'wallet', l: 'Wallet / Points' },
  { v: 'history', l: 'Bid History' },
  { v: 'settings', l: 'Settings' },
  { v: 'support', l: 'Help & Support' },
  { v: 'subscription', l: 'Subscription' },
  { v: 'notifications', l: 'Notification list' },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ───────────────────────── FCM (Android) ───────────────────────── */

interface ServiceAccount { project_id: string; client_email: string; private_key: string; token_uri?: string }
let sa: ServiceAccount | null | undefined;

function loadServiceAccount(): ServiceAccount | null {
  if (sa !== undefined) return sa;
  try {
    const raw = process.env.FCM_SERVICE_ACCOUNT_JSON
      || (process.env.FCM_SERVICE_ACCOUNT_B64 ? Buffer.from(process.env.FCM_SERVICE_ACCOUNT_B64, 'base64').toString('utf8') : '')
      || (process.env.FCM_SERVICE_ACCOUNT_PATH ? readFileSync(process.env.FCM_SERVICE_ACCOUNT_PATH, 'utf8') : '');
    if (!raw) return (sa = null);
    const j = JSON.parse(raw);
    if (!j.project_id || !j.client_email || !j.private_key) throw new Error('project_id / client_email / private_key missing');
    j.private_key = String(j.private_key).replace(/\\n/g, '\n');
    sa = j as ServiceAccount;
  } catch (e) {
    console.error('[push] FCM service account is invalid:', (e as Error).message);
    sa = null;
  }
  return sa;
}

export const fcmStatus = () => { const s = loadServiceAccount(); return { configured: !!s, projectId: s?.project_id ?? null }; };

let cachedToken: { token: string; exp: number } | null = null;
let inflight: Promise<string> | null = null;

/** One Google token request at a time, even when 25 messages start together. */
function accessToken(): Promise<string> {
  inflight ??= fetchAccessToken().finally(() => { inflight = null; });
  return inflight;
}

async function fetchAccessToken(): Promise<string> {
  const s = loadServiceAccount();
  if (!s) throw new Error('FCM is not configured');
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp - 60 > now) return cachedToken.token;

  const tokenUri = s.token_uri || 'https://oauth2.googleapis.com/token';
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: s.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: tokenUri, iat: now, exp: now + 3600,
  })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(s.private_key).toString('base64url');

  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
  });
  if (!res.ok) throw new Error(`FCM auth failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const j: any = await res.json();
  cachedToken = { token: j.access_token, exp: now + Number(j.expires_in ?? 3600) };
  return cachedToken.token;
}


/** Checks that the Firebase key really works (login + permission) without sending anything to a phone. */
export async function fcmPing(): Promise<{ ok: boolean; message: string }> {
  const s = loadServiceAccount();
  if (!s) return { ok: false, message: 'FCM_SERVICE_ACCOUNT_B64 / _JSON / _PATH is not set (or the JSON is invalid)' };
  try {
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${s.project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ validate_only: true, message: { token: 'ping-check-token', notification: { title: 'ping', body: 'ping' } } }),
    });
    const j: any = await res.json().catch(() => ({}));
    const status = j?.error?.status ?? '';
    // an "invalid token" answer proves login + project + permission are all fine
    if (res.ok || status === 'INVALID_ARGUMENT' || status === 'NOT_FOUND') return { ok: true, message: `Firebase accepted the key (project ${s.project_id})` };
    if (status === 'PERMISSION_DENIED') return { ok: false, message: 'PERMISSION_DENIED – enable "Firebase Cloud Messaging API (V1)" in Google Cloud for this project, and use a key from the SAME Firebase project' };
    return { ok: false, message: `${status || res.status}: ${j?.error?.message ?? 'unexpected answer'}` };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

type One = { r: 'ok' | 'invalid' | 'fail'; err?: string };

async function sendFcmOne(token: string, p: PushPayload, attempt = 0): Promise<One> {
  const s = loadServiceAccount();
  if (!s) return { r: 'fail', err: 'FCM is not configured on the server' };
  try {
    const message: any = {
      token,
      notification: { title: p.title, body: p.body, ...(p.imageUrl ? { image: p.imageUrl } : {}) },
      data: { ...(p.route ? { route: p.route } : {}), title: p.title, body: p.body },
      android: {
        priority: 'HIGH',
        ttl: '86400s',
        notification: {
          channel_id: 'default', sound: 'default', notification_priority: 'PRIORITY_MAX', visibility: 'PUBLIC',
          ...(p.imageUrl ? { image: p.imageUrl } : {}),
        },
      },
      apns: {
        headers: { 'apns-priority': '10' },
        payload: { aps: { sound: 'default', 'mutable-content': 1 } },
        ...(p.imageUrl ? { fcm_options: { image: p.imageUrl } } : {}),
      },
    };
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${s.project_id}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
    });
    if (res.ok) return { r: 'ok' };

    const j: any = await res.json().catch(() => ({}));
    const status: string = j?.error?.status ?? '';
    const text = JSON.stringify(j?.error ?? {});
    if (status === 'NOT_FOUND' || text.includes('UNREGISTERED') || (status === 'INVALID_ARGUMENT' && /registration token|not a valid FCM/i.test(j?.error?.message ?? ''))) {
      return { r: 'invalid', err: status || 'UNREGISTERED' };
    }
    if (res.status === 401) cachedToken = null;
    if ((res.status === 429 || res.status === 401 || res.status >= 500) && attempt < 2) { await sleep(600 * (attempt + 1)); return sendFcmOne(token, p, attempt + 1); }
    return { r: 'fail', err: j?.error?.message ?? `HTTP ${res.status}` };
  } catch (e) {
    if (attempt < 2) { await sleep(600 * (attempt + 1)); return sendFcmOne(token, p, attempt + 1); }
    return { r: 'fail', err: (e as Error).message };
  }
}

/* ───────────────────────── Expo push (iOS) ───────────────────────── */

async function sendExpoChunk(chunk: { d: PushDevice; p: PushPayload }[]): Promise<One[]> {
  try {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: {
        accept: 'application/json', 'content-type': 'application/json',
        ...(process.env.EXPO_ACCESS_TOKEN ? { authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}),
      },
      body: JSON.stringify(chunk.map(({ d, p }) => ({
        to: d.token, title: p.title, body: p.body, sound: 'default', priority: 'high', channelId: 'default',
        data: { ...(p.route ? { route: p.route } : {}) },
        ...(p.imageUrl ? { richContent: { image: p.imageUrl }, mutableContent: true } : {}),
      }))),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(j.data)) return chunk.map(() => ({ r: 'fail', err: j?.errors?.[0]?.message ?? `Expo push HTTP ${res.status}` }) as One);
    return j.data.map((t: any): One => t.status === 'ok' ? { r: 'ok' }
      : t.details?.error === 'DeviceNotRegistered' ? { r: 'invalid', err: 'DeviceNotRegistered' } : { r: 'fail', err: t.message ?? 'Expo push error' });
  } catch (e) {
    return chunk.map(() => ({ r: 'fail', err: (e as Error).message }) as One);
  }
}

/* ───────────────────────── delivery ───────────────────────── */

/** Sends to many devices. `payloadOf` lets every device get its own text (used for "{bids}" / "{name}"). */
export async function deliver(devices: PushDevice[], payloadOf: (d: PushDevice) => PushPayload): Promise<DeliverResult> {
  const out: DeliverResult = { sent: 0, failed: 0, invalid: 0, firstError: null };
  const badTokens: string[] = [];
  const note = (r: One, d: PushDevice) => {
    if (r.r === 'ok') out.sent++;
    else if (r.r === 'invalid') { out.invalid++; badTokens.push(d.token); }
    else { out.failed++; out.firstError ??= r.err ?? 'Unknown error'; }
  };

  const fcm = devices.filter((d) => d.provider === 'fcm');
  const expo = devices.filter((d) => d.provider === 'expo');

  // FCM: 25 requests in parallel
  for (let i = 0; i < fcm.length; i += 25) {
    const batch = fcm.slice(i, i + 25);
    const rs = await Promise.all(batch.map((d) => sendFcmOne(d.token, payloadOf(d))));
    rs.forEach((r, k) => note(r, batch[k]));
  }
  // Expo: 100 per request
  for (let i = 0; i < expo.length; i += 100) {
    const batch = expo.slice(i, i + 100).map((d) => ({ d, p: payloadOf(d) }));
    const rs = await sendExpoChunk(batch);
    rs.forEach((r, k) => note(r, batch[k].d));
  }

  if (badTokens.length) {
    await collection('push_devices').updateMany({ token: { $in: badTokens } }, { $set: { invalidAt: new Date() } }).catch(() => {});
  }
  return out;
}

/* ───────────────────────── audience ───────────────────────── */

const toDevice = (d: any): PushDevice => ({ id: d.id, deviceId: d.deviceId, token: d.token, provider: d.provider, platform: d.platform, userId: d.userId ?? null });

/**
 * Devices for an audience. Users who are suspended / blocked, or who switched that kind of notification OFF
 * in the app's settings (`category`), are skipped.
 */
export async function resolveDevices(a: Audience, category: 'announcements' | 'results' | null): Promise<PushDevice[]> {
  const filter: any = { invalidAt: null };

  if (a.type === 'registered') filter.userId = { $ne: null };
  if (a.type === 'users') filter.userId = { $in: a.userIds };
  if (a.type === 'market_bidders') {
    const ids = await collection('market_bids').distinct('userId', { marketId: a.marketId, createdAt: { $gte: new Date(Date.now() - 24 * 3600_000) } });
    if (!ids.length) return [];
    filter.userId = { $in: ids };
  }

  const all = await collection('push_devices').find(filter).sort({ id: 1 }).limit(200_000).toArray();
  const seen = new Set<string>(); // one notification per phone, even if the same token has two records
  const docs = all.filter((d: any) => (seen.has(d.token) ? false : (seen.add(d.token), true)));
  const userIds = [...new Set(docs.map((d: any) => d.userId).filter((x: any) => x != null))] as number[];
  if (!userIds.length) return docs.map(toDevice);

  const [active, profiles] = await Promise.all([
    collection('users').find({ id: { $in: userIds }, status: 'active', deletedAt: null }, { projection: { id: 1 } }).toArray(),
    category ? collection('user_profiles').find({ userId: { $in: userIds } }, { projection: { userId: 1, preferences: 1 } }).toArray() : Promise.resolve([]),
  ]);
  const okUsers = new Set(active.map((u: any) => u.id));
  const muted = new Set(profiles.filter((p: any) => category && p.preferences?.notifications?.[category] === false).map((p: any) => p.userId));

  return docs.filter((d: any) => d.userId == null || (okUsers.has(d.userId) && !muted.has(d.userId))).map(toDevice);
}

/* ───────────────────────── templates (automatic notifications) ───────────────────────── */

export const TEMPLATE_KEYS = ['welcome', 'open_result', 'close_result'] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

export const TEMPLATE_DEFAULTS: Record<TemplateKey, { label: string; when: string; enabled: boolean; title: string; body: string; imageUrl: string; route: string }> = {
  welcome: {
    label: 'Welcome (app installed)', when: 'Sent once to every phone when the app is opened for the first time after install.',
    enabled: true, title: 'Welcome to RajDarbar 🎉', body: 'Thanks for installing! Open the app to see live market results and start predicting.', imageUrl: '', route: 'home',
  },
  open_result: {
    label: 'Open result declared', when: 'Sent automatically to users who placed a bid in that market, when its OPEN result comes.',
    enabled: true, title: '📢 {market} · Open result', body: 'Open result is out: {result}. You have {bids} bid(s) in this market – tap to check.', imageUrl: '', route: 'history',
  },
  close_result: {
    label: 'Close / final result declared', when: 'Sent automatically to users who placed a bid in that market, when its FULL result comes.',
    enabled: true, title: '✅ {market} · Result declared', body: 'Final result: {result}. Open Bid History to see whether you won.', imageUrl: '', route: 'history',
  },
};

export const TEMPLATE_VARS = ['{market}', '{result}', '{open}', '{jodi}', '{close}', '{bids}', '{name}'];

export async function getTemplate(key: TemplateKey) {
  const d = TEMPLATE_DEFAULTS[key];
  const doc = await collection('push_templates').findOneAndUpdate(
    { key },
    { $setOnInsert: { key, enabled: d.enabled, title: d.title, body: d.body, imageUrl: d.imageUrl, route: d.route, sentCount: 0, createdAt: new Date() } },
    { upsert: true, returnDocument: 'after' },
  );
  return doc as any;
}

export const render = (text: string, vars: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)).replace(/\s+/g, ' ').trim();

/* ───────────────────────── welcome + manual campaigns ───────────────────────── */

export async function sendWelcome(device: PushDevice) {
  const t = await getTemplate('welcome');
  if (!t.enabled) return;
  const r = await deliver([device], () => ({ title: render(t.title, {}), body: render(t.body, {}), imageUrl: t.imageUrl || null, route: t.route || null }));
  if (r.sent) await collection('push_templates').updateOne({ key: 'welcome' }, { $inc: { sentCount: r.sent } });
  if (r.failed && r.firstError) console.error('[push] welcome failed:', r.firstError);
}

/** Runs a campaign that the admin created (status 'sending' -> 'done'). Called in the background. */
export async function runCampaign(campaignId: number) {
  const campaigns = collection('push_campaigns');
  const c: any = await campaigns.findOne({ id: campaignId });
  if (!c) return;
  try {
    const devices = await resolveDevices(c.audience, 'announcements');
    await campaigns.updateOne({ id: campaignId }, { $set: { targets: devices.length } });
    const payload: PushPayload = { title: c.title, body: c.body, imageUrl: c.imageUrl || null, route: c.route || null };
    const r = await deliver(devices, () => payload);
    await campaigns.updateOne({ id: campaignId }, { $set: { status: 'done', targets: devices.length, sent: r.sent, failed: r.failed, invalid: r.invalid, error: r.firstError, finishedAt: new Date() } });
  } catch (e) {
    await campaigns.updateOne({ id: campaignId }, { $set: { status: 'failed', error: (e as Error).message, finishedAt: new Date() } });
  }
}

export async function createCampaignRecord(doc: Record<string, unknown>) {
  const id = await nextId('push_campaigns');
  await collection('push_campaigns').insertOne({ id, status: 'sending', targets: 0, sent: 0, failed: 0, invalid: 0, error: null, createdAt: new Date(), finishedAt: null, ...doc });
  return id;
}