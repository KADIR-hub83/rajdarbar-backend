import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { collection, nextId, withMongoTransaction, isMongoDuplicateKey } from '../../db/mongo.js';
import { conflict, HttpError, notFound } from '../../lib/errors.js';
import { emitActivity } from '../../lib/events.js';
import { clientIp, idParam, offsetOf, paged, pageQ, plainText } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import { buildReport, toCsv, toPdf, toXlsx } from '../../services/reports.js';
import { emailSchema, mobileSchema, usernameSchema } from '../../services/auth.js';
import { channelOf, normalizeTarget, sendOtp } from '../../services/otp.js';
import { applyPoints } from '../../services/points.js';
import { revokeAll } from '../../services/sessions.js';
import { audit } from '../../services/audit.js';
import { anonymizeUser } from '../me.js';

const r = Router();
const reason = z.string().trim().min(3).max(500);
const users = () => collection('users');
const profiles = () => collection('user_profiles');
const wallets = () => collection('virtual_points_accounts');
const ledger = () => collection('virtual_points_ledger');
const history = () => collection('login_history');
const sessions = () => collection('user_sessions');
const predictions = () => collection('predictions');
const results = () => collection('prediction_results');
const games = () => collection('games');
const activityDays = () => collection('user_activity_days');
const adminLogs = () => collection('admin_activity_logs');
const bankVerificationRequests = () =>
  collection('bank_verification_requests');

async function mongoAudit(req: any, action: string, target?: { type: string; id: string | number }, details: Record<string, unknown> = {}, session?: any) {
  await adminLogs().insertOne({
    id: await nextId('admin_activity_logs'),
    adminId: req.admin?.id ?? null,
    action,
    targetType: target?.type ?? null,
    targetId: target ? String(target.id) : null,
    details,
    ip: clientIp(req),
    createdAt: new Date(),
  }, session ? { session } : {});
}

const ListQ = pageQ.extend({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['pending', 'active', 'suspended', 'blocked', 'deleted']).optional(),
  sort: z.enum(['id', 'username', 'created_at', 'last_active_at', 'balance', 'status']).default('created_at'),
  dir: z.enum(['asc', 'desc']).default('desc'),
});

function searchFilter(search?: string) {
  if (!search) return {};
  const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(escaped, 'i');
  const numeric = /^\d+$/.test(search) ? Number(search) : -1;
  return {
    $or: [
      { username: rx }, { email: rx }, { mobile: rx },
      { id: numeric },
    ],
  };
}

r.get('/', can('users.read'), async (req, res) => {
  const b = ListQ.parse(req.query);
  const filter: any = b.status === 'deleted'
    ? { deletedAt: { $ne: null } }
    : { deletedAt: null };
  if (b.status && b.status !== 'deleted') filter.status = b.status;
  const sf = searchFilter(b.search);
  if (sf.$or) Object.assign(filter, sf);

  const sortFields: Record<string, string> = {
    id: 'id', username: 'usernameLower', created_at: 'createdAt',
    last_active_at: 'lastActiveAt', balance: 'balance', status: 'status',
  };

  const total = await users().countDocuments(filter);
  let items: any[] = await users().find(filter)
    .sort({ [sortFields[b.sort]]: b.dir === 'asc' ? 1 : -1, id: -1 })
    .skip(offsetOf(b)).limit(b.pageSize).toArray();

  if (b.sort === 'balance') {
    const ids = items.map((u: any) => u.id);
    const balances = await wallets().find({ userId: { $in: ids } }).toArray();
    const balanceMap = new Map(balances.map((w: any) => [w.userId, w.balance]));
    items = items.map((u: any) => ({ ...u, balance: balanceMap.get(u.id) ?? 0 }))
      .sort((a: any, b: any) => (b.dir === 'asc' ? 1 : -1) * ((a.balance ?? 0) - (b.balance ?? 0)));
  } else {
    const ids = items.map((u: any) => u.id);
    const [ps, ws] = await Promise.all([
      profiles().find({ userId: { $in: ids } }).toArray(),
      wallets().find({ userId: { $in: ids } }).toArray(),
    ]);
    const pMap = new Map(ps.map((p: any) => [p.userId, p]));
    const wMap = new Map(ws.map((w: any) => [w.userId, w]));
    items = items.map((u: any) => {
      const p: any = pMap.get(u.id);
      const w: any = wMap.get(u.id);
      return {
        id: u.id, username: u.username, email: u.email, mobile: u.mobile,
        status: u.status, created_at: u.createdAt, last_active_at: u.lastActiveAt,
        full_name: p?.fullName ?? null, avatar_url: p?.avatarUrl ?? null,
        balance: w?.balance ?? 0,
      };
    });
  }
  res.json(paged(items, total, b));
});

// Export currently uses the legacy report service; it will be migrated separately.
r.get('/export', can('users.read'), async (req, res) => {
  const b = z.object({ format: z.enum(['csv', 'xlsx', 'pdf']).default('csv'), search: z.string().optional(), status: z.string().optional() }).parse(req.query);
  const rep = await buildReport('registrations', { range: 'custom', from: '2000-01-01', to: new Date().toISOString().slice(0, 10), tz: env.APP_TIMEZONE, search: b.search, status: b.status, format: b.format }, { wide: true });
  await audit(req, 'users.export', undefined, { format: b.format, rows: rep.rows.length });
  const name = `users-${new Date().toISOString().slice(0, 10)}`;
  if (b.format === 'csv') return void res.type('text/csv').attachment(`${name}.csv`).send(toCsv(rep));
  if (b.format === 'xlsx') return void res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`${name}.xlsx`).send(await toXlsx(rep));
  res.type('application/pdf').attachment(`${name}.pdf`).send(await toPdf(rep, req.admin!.name));
});

// GET /users/bank-verification
// Lists bank / UPI verification requests for the admin panel.
const BankVerificationListQ = pageQ.extend({
  status: z.enum([
    'all',
    'provider_setup_required',
    'pending',
    'verified',
    'rejected',
  ]).default('all'),
});

r.get('/bank-verification', can('users.read'), async (req, res) => {
  const b = BankVerificationListQ.parse(req.query);

  const filter: Record<string, unknown> =
    b.status === 'all' ? {} : { status: b.status };

  const total = await bankVerificationRequests().countDocuments(filter);

  const requests = await bankVerificationRequests()
    .find(filter)
    .sort({ createdAt: -1 })
    .skip(offsetOf(b))
    .limit(b.pageSize)
    .toArray();

  const userIds = [
    ...new Set(requests.map((request: any) => request.userId)),
  ];

  const [userDocs, profileDocs] = await Promise.all([
    users().find({ id: { $in: userIds } }).toArray(),
    profiles().find({ userId: { $in: userIds } }).toArray(),
  ]);

  const userMap = new Map(
    userDocs.map((user: any) => [user.id, user]),
  );

  const profileMap = new Map(
    profileDocs.map((profile: any) => [profile.userId, profile]),
  );

  const items = requests.map((request: any) => {
    const user: any = userMap.get(request.userId);
    const profile: any = profileMap.get(request.userId);

    return {
      id: request.id,
      user_id: request.userId,
      username: user?.username ?? 'Deleted user',
      full_name: profile?.fullName ?? null,
      method: request.method,
      status: request.status,
      provider: request.provider ?? null,
      verified: request.verified === true,
      consent_at: request.consentAt ?? null,
      created_at: request.createdAt,
      updated_at: request.updatedAt,
    };
  });

  res.json(paged(items, total, b));
});

r.get('/:id', can('users.read'), async (req, res) => {
  const id = idParam(req);
  const u: any = await users().findOne({ id });
  if (!u) throw notFound('User not found');
const [
  p, w, allLedger, days, logins, sess, preds, userGames,
  verificationRequests,
] = await Promise.all([
    profiles().findOne({ userId: id }),
    wallets().findOne({ userId: id }),
    ledger().find({ userId: id }).toArray(),
    activityDays().find({ userId: id }).toArray(),
    history().find({ userId: id }).sort({ id: -1 }).limit(20).toArray(),
    sessions().find({ userId: id }).sort({ createdAt: -1 }).limit(20).toArray(),
    predictions().find({ userId: id }).sort({ id: -1 }).limit(20).toArray(),
    predictions().aggregate([
      { $match: { userId: id } },
      { $group: { _id: '$gameId', predictions: { $sum: 1 }, points_staked: { $sum: '$pointsStaked' }, last_played: { $max: '$createdAt' } } },
      { $sort: { predictions: -1 } },
    ]).toArray(),
        bankVerificationRequests()
      .find({ userId: id })
      .sort({ createdAt: -1 })
      .limit(10)
      .toArray(),
  ]);

  
  const gameIds = [...new Set(preds.map((x: any) => x.gameId))];
  const resultIds = preds.map((x: any) => x.id);
  const [gameDocs, resultDocs] = await Promise.all([
    games().find({ id: { $in: gameIds } }).toArray(),
    results().find({ predictionId: { $in: resultIds } }).toArray(),
  ]);
  const gameMap = new Map(gameDocs.map((g: any) => [g.id, g]));
  const resultMap = new Map(resultDocs.map((x: any) => [x.predictionId, x]));
  const consent = p?.preferences?.privacy?.locationConsent === true;
  const received = allLedger.filter((x: any) => x.amount > 0).reduce((s: number, x: any) => s + x.amount, 0);
  const used = -allLedger.filter((x: any) => x.kind === 'game_stake').reduce((s: number, x: any) => s + x.amount, 0);
  const awarded = allLedger.filter((x: any) => x.kind === 'game_win').reduce((s: number, x: any) => s + x.amount, 0);
  const byKind = Object.values(allLedger.reduce((acc: any, x: any) => {
    acc[x.kind] ??= { kind: x.kind, total: 0, entries: 0 };
    acc[x.kind].total += x.amount; acc[x.kind].entries++;
    return acc;
  }, {})).sort((a: any, b: any) => a.kind.localeCompare(b.kind));
  res.json({
    user: {
      id: u.id, username: u.username, email: u.email, mobile: u.mobile,
      email_verified_at: u.emailVerifiedAt, mobile_verified_at: u.mobileVerifiedAt,
      status: u.status, status_reason: u.statusReason, created_at: u.createdAt,
      last_login_at: u.lastLoginAt, last_active_at: u.lastActiveAt,
      deleted_at: u.deletedAt, full_name: p?.fullName, avatar_url: p?.avatarUrl,
      balance: w?.balance ?? 0,
    },
        bank_verification: {
      verified: false,
      requests: verificationRequests.map((v: any) => ({
        id: v.id,
        method: v.method,
        status: v.status,
        provider: v.provider ?? null,
        consent_at: v.consentAt,
        created_at: v.createdAt,
        updated_at: v.updatedAt,
      })),
    },
    points: { balance: w?.balance ?? 0, received, used, awarded, byKind },
    usage: { totalSeconds: days.reduce((s: number, x: any) => s + x.seconds, 0), daysActive: days.length },
    logins: logins.map((l: any) => ({
      id: l.id, success: l.success, failure_reason: l.failureReason,
      ip: l.ip, device_info: l.deviceInfo, user_agent: l.userAgent,
      approx_location: consent ? l.approxLocation : null, created_at: l.createdAt,
    })),
    locationConsent: consent,
    sessions: sess.map((s: any) => ({
      id: s.id, device_info: s.deviceInfo, user_agent: s.userAgent,
      ip: s.ip, created_at: s.createdAt, last_seen_at: s.lastSeenAt,
      usage_seconds: s.usageSeconds, revoked_at: s.revokedAt,
      active: !s.revokedAt && s.expiresAt > new Date(),
    })),
    predictions: preds.map((x: any) => {
      const g: any = gameMap.get(x.gameId); const rr: any = resultMap.get(x.id);
      return {
        id: x.id, prediction_code: `PRD-${String(x.id).padStart(8, '0')}`,
        game_name: g?.name ?? 'Unknown game', type: x.type, choice: x.choice,
        points_staked: x.pointsStaked, status: x.status, outcome: rr?.outcome ?? null,
        points_awarded: rr?.pointsAwarded ?? null, created_at: x.createdAt,
      };
    }),
    gameActivity: userGames.map((x: any) => {
      const g: any = gameMap.get(x._id);
      return { game_id: x._id, name: g?.name ?? 'Unknown game', predictions: x.predictions, points_staked: x.points_staked, last_played: x.last_played };
    }),
  });
});

r.patch('/:id', can('users.write'), async (req, res) => {
  const id = idParam(req);
  const b = z.object({
    fullName: plainText(1, 80).nullable().optional(),
    username: usernameSchema.optional(), email: emailSchema.nullable().optional(),
    mobile: mobileSchema.nullable().optional(), reason,
  }).parse(req.body);
  const before: any = await users().findOne({ id, deletedAt: null });
  if (!before) throw notFound('User not found');
  const email = b.email === undefined ? before.email : b.email;
  const mobile = b.mobile === undefined ? before.mobile : b.mobile;
  if (!email && !mobile) throw new HttpError(400, 'CONTACT_REQUIRED', 'A user needs an email or a mobile number');
  const now = new Date();
  try {
    await withMongoTransaction(async (session) => {
      await users().updateOne({ id, deletedAt: null }, { $set: {
        ...(b.username ? { username: b.username, usernameLower: b.username.toLowerCase() } : {}),
        email, emailLower: email?.toLowerCase() ?? null, mobile,
        ...(email !== before.email ? { emailVerifiedAt: null } : {}),
        ...(mobile !== before.mobile ? { mobileVerifiedAt: null } : {}),
        updatedAt: now,
      } }, { session });
      if ('fullName' in b) await profiles().updateOne({ userId: id }, { $set: { fullName: b.fullName ?? null, updatedAt: now } }, { session });
      await mongoAudit(req, 'user.edit', { type: 'user', id }, { reason: b.reason, before: { username: before.username, email: before.email, mobile: before.mobile }, after: { username: b.username ?? before.username, email, mobile } }, session);
    });
  } catch (e) { if (isMongoDuplicateKey(e)) throw conflict('Username, email or mobile already in use', 'DUPLICATE'); throw e; }
  res.json({ ok: true });
});

const TRANSITIONS: Record<string, { from: string[]; to: string }> = {
  suspend: { from: ['active'], to: 'suspended' }, reactivate: { from: ['suspended'], to: 'active' },
  block: { from: ['active', 'suspended'], to: 'blocked' }, unblock: { from: ['blocked'], to: 'active' },
};
r.post('/:id/status', can('users.status'), async (req, res) => {
  const id = idParam(req);
  const b = z.object({ action: z.enum(['suspend', 'reactivate', 'block', 'unblock']), reason }).parse(req.body);
  const t = TRANSITIONS[b.action]; const now = new Date();
  await withMongoTransaction(async (session) => {
    const u: any = await users().findOne({ id, deletedAt: null }, { session });
    if (!u) throw notFound('User not found');
    if (!t.from.includes(u.status)) throw conflict(`Cannot ${b.action} a user who is ${u.status}`, 'INVALID_TRANSITION');
    await users().updateOne({ id, deletedAt: null }, { $set: { status: t.to, statusReason: b.reason, updatedAt: now } }, { session });
    if (t.to !== 'active') await sessions().updateMany({ userId: id, revokedAt: null }, { $set: { revokedAt: now } }, { session });
    await mongoAudit(req, `user.${b.action}`, { type: 'user', id }, { reason: b.reason, from: u.status, to: t.to }, session);
  });
  res.json({ ok: true, status: t.to });
});

r.delete('/:id', can('users.delete'), async (req, res) => {
  const id = idParam(req); const { reason: why } = z.object({ reason }).parse(req.body);
  const u = await users().findOne({ id, deletedAt: null });
  if (!u) throw notFound('User not found');
  await anonymizeUser(id);
  await mongoAudit(req, 'user.delete', { type: 'user', id }, { reason: why });
  res.json({ ok: true });
});

r.post('/:id/reset-password', can('users.write'), async (req, res) => {
  const id = idParam(req);
  const u: any = await users().findOne({ id, deletedAt: null });
  if (!u) throw notFound('User not found');
  const target = u.emailVerifiedAt ? u.email : u.mobileVerifiedAt ? u.mobile : null;
  if (!target) throw conflict('The user has no verified contact to send a reset code to', 'NO_VERIFIED_CONTACT');
  await sendOtp(id, normalizeTarget(target), 'reset_password');
  await revokeAll('user', id);
  await mongoAudit(req, 'user.reset_password_initiated', { type: 'user', id }, { channel: channelOf(target) });
  res.json({ ok: true, channel: channelOf(target) });
});

const Adjust = z.object({ type: z.enum(['award', 'deduct']), amount: z.number().int().min(1).max(1_000_000), reason });
export async function adjustPoints(req: any, userId: number, b: z.infer<typeof Adjust>) {
  const entry = await withMongoTransaction(async (session) => {
    const user = await users().findOne({ id: userId, deletedAt: null }, { session });
    if (!user) throw notFound('User not found');
    const e = await applyPoints(session, {
      userId, kind: b.type === 'award' ? 'admin_award' : 'admin_deduct',
      amount: b.type === 'award' ? b.amount : -b.amount, reason: b.reason,
      adminId: req.admin.id, refType: 'admin', refId: req.admin.id,
    });
    const now = new Date();
    await collection('notifications').insertOne({
      id: await nextId('notifications'), userId, type: 'points',
      title: b.type === 'award' ? 'Points awarded' : 'Points adjusted',
      body: `${b.type === 'award' ? '+' : '-'}${b.amount} virtual points. Reason: ${b.reason}`,
      createdBy: req.admin.id, expiresAt: null, createdAt: now, deletedAt: null,
    }, { session });
    await adminLogs().insertOne({
      id: await nextId('admin_activity_logs'), adminId: req.admin.id,
      action: b.type === 'award' ? 'points.award' : 'points.deduct',
      targetType: 'user', targetId: String(userId),
      details: { amount: b.amount, reason: b.reason, ledgerId: e.id },
      ip: clientIp(req), createdAt: now,
    }, { session });
    return e;
  });
  emitActivity('points');
  return entry;
}
r.post('/:id/points', can('points.adjust'), async (req, res) => res.status(201).json(await adjustPoints(req, idParam(req), Adjust.parse(req.body))));

r.get('/:id/ledger', can('points.read'), async (req, res) => {
  const p = pageQ.parse(req.query); const id = idParam(req);
  const total = await ledger().countDocuments({ userId: id });
  const rows = await ledger().find({ userId: id }).sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray();
  const adminIds = [...new Set(rows.map((x: any) => x.adminId).filter((x: any) => x != null))];
  const admins = await collection('admins').find({ id: { $in: adminIds } }).toArray();
  const adminMap = new Map(admins.map((a: any) => [a.id, a.name]));
  res.json(paged(rows.map((x: any) => ({
    id: x.id, kind: x.kind, amount: x.amount, balance_after: x.balanceAfter,
    reason: x.reason, created_at: x.createdAt, admin_name: adminMap.get(x.adminId) ?? null,
  })), total, p));
});

r.get('/:id/predictions', can('predictions.read'), async (req, res) => {
  const p = pageQ.parse(req.query); const id = idParam(req);
  const total = await predictions().countDocuments({ userId: id });
  const rows = await predictions().find({ userId: id }).sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray();
  const gameIds = [...new Set(rows.map((x: any) => x.gameId))];
  const predIds = rows.map((x: any) => x.id);
  const [gs, rs] = await Promise.all([games().find({ id: { $in: gameIds } }).toArray(), results().find({ predictionId: { $in: predIds } }).toArray()]);
  const gm = new Map(gs.map((g: any) => [g.id, g.name])); const rm = new Map(rs.map((x: any) => [x.predictionId, x]));
  res.json(paged(rows.map((x: any) => {
    const rr: any = rm.get(x.id);
    return { id: x.id, prediction_code: `PRD-${String(x.id).padStart(8, '0')}`, game_name: gm.get(x.gameId) ?? null, type: x.type, choice: x.choice, points_staked: x.pointsStaked, status: x.status, outcome: rr?.outcome ?? null, points_awarded: rr?.pointsAwarded ?? null, result_number: rr?.resultNumber ?? null, created_at: x.createdAt };
  }), total, p));
});

r.get('/:id/logins', can('users.read'), async (req, res) => {
  const p = pageQ.parse(req.query); const id = idParam(req);
  const total = await history().countDocuments({ userId: id });
  const rows = await history().find({ userId: id }).sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray();
  res.json(paged(rows.map((x: any) => ({ id: x.id, success: x.success, failure_reason: x.failureReason, ip: x.ip, device_info: x.deviceInfo, user_agent: x.userAgent, created_at: x.createdAt })), total, p));
});

r.get('/:id/activity', can('users.read'), async (req, res) => {
  const p = pageQ.parse(req.query); const id = idParam(req);
  const [ls, ps, pts, acts] = await Promise.all([
    history().find({ userId: id }).toArray(),
    predictions().find({ userId: id }).toArray(),
    ledger().find({ userId: id }).toArray(),
    adminLogs().find({ targetType: 'user', targetId: String(id) }).toArray(),
  ]);
  const combined = [
    ...ls.map((x: any) => ({ created_at: x.createdAt, kind: 'login', summary: x.success ? 'Signed in' : `Failed sign-in: ${x.failureReason ?? ''}` })),
    ...ps.map((x: any) => ({ created_at: x.createdAt, kind: 'prediction', summary: `Prediction PRD-${String(x.id).padStart(8, '0')} (${x.pointsStaked} pts)` })),
    ...pts.map((x: any) => ({ created_at: x.createdAt, kind: 'points', summary: `${x.kind} ${x.amount}${x.reason ? ` - ${x.reason}` : ''}` })),
    ...acts.map((x: any) => ({ created_at: x.createdAt, kind: 'admin', summary: x.action })),
  ].sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  res.json(paged(combined.slice(offsetOf(p), offsetOf(p) + p.pageSize), combined.length, p));
});

export default r;
