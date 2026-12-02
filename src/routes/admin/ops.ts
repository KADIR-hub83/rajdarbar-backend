import { Router } from 'express';
import { z } from 'zod';
import { collection, nextId, withMongoTransaction } from '../../db/mongo.js';
import { randomInt } from 'node:crypto';
import { conflict, notFound } from '../../lib/errors.js';
import { emitActivity } from '../../lib/events.js';
import { idParam, likePattern, offsetOf, paged, pageQ, plainText, Where } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import { audit } from '../../services/audit.js';
import { charts, overview, RangeQ, todayCards } from '../../services/analytics.js';
import { buildReport, REPORT_TYPES, ReportQ, toCsv, toPdf, toXlsx } from '../../services/reports.js';
import { getSettings, invalidateSettings, SETTING_DEFS } from '../../services/settings.js';
import { adjustPoints } from './users.js';
import { invalidate } from '../../lib/cache.js';

const r = Router();
const tzQ = z.object({ tz: z.string().optional() });

/* Analytics */
r.get('/analytics/overview', can('analytics.read'), async (req, res) => res.json(await overview(tzQ.parse(req.query).tz)));
r.get('/analytics/today', can('analytics.read'), async (req, res) => res.json(await todayCards(tzQ.parse(req.query).tz)));
r.get('/analytics/charts', can('analytics.read'), async (req, res) => res.json(await charts(RangeQ.parse(req.query))));

/* Virtual points - MongoDB */
r.get('/points/summary', can('points.read'), async (_req, res) => {
  const ledger = collection('virtual_points_ledger');
  const accounts = collection('virtual_points_accounts');

  const [agg, accountAgg, ledgerEntries] = await Promise.all([
    ledger.aggregate([
      { $group: {
        _id: null,
        total_issued: { $sum: { $cond: [{ $in: ['$kind', ['signup_bonus', 'promo', 'coupon', 'admin_award']] }, '$amount', 0] } },
        total_used: { $sum: { $cond: [{ $eq: ['$kind', 'game_stake'] }, { $multiply: ['$amount', -1] }, 0] } },
        total_awarded_wins: { $sum: { $cond: [{ $eq: ['$kind', 'game_win'] }, '$amount', 0] } },
        admin_awarded: { $sum: { $cond: [{ $eq: ['$kind', 'admin_award'] }, '$amount', 0] } },
        admin_deducted: { $sum: { $cond: [{ $eq: ['$kind', 'admin_deduct'] }, { $multiply: ['$amount', -1] }, 0] } },
      } },
    ]).toArray(),
    accounts.aggregate([
      { $group: { _id: null, points_in_circulation: { $sum: '$balance' } } },
    ]).toArray(),
    ledger.countDocuments(),
  ]);

  res.json({
    total_issued: agg[0]?.total_issued ?? 0,
    total_used: agg[0]?.total_used ?? 0,
    total_awarded_wins: agg[0]?.total_awarded_wins ?? 0,
    admin_awarded: agg[0]?.admin_awarded ?? 0,
    admin_deducted: agg[0]?.admin_deducted ?? 0,
    points_in_circulation: accountAgg[0]?.points_in_circulation ?? 0,
    ledger_entries: ledgerEntries,
  });
});

r.get('/points/ledger', can('points.read'), async (req, res) => {
  const p = pageQ.extend({
    kind: z.string().max(30).optional(),
    userId: z.coerce.number().int().optional(),
    search: z.string().max(80).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).parse(req.query);

  const filter: any = {};
  if (p.kind) filter.kind = p.kind;
  if (p.userId !== undefined) filter.userId = p.userId;

  if (p.from || p.to) {
    filter.createdAt = {};
    if (p.from) filter.createdAt.$gte = new Date(`${p.from}T00:00:00.000Z`);
    if (p.to) {
      const end = new Date(`${p.to}T00:00:00.000Z`);
      end.setUTCDate(end.getUTCDate() + 1);
      filter.createdAt.$lt = end;
    }
  }

  if (p.search) {
    const escaped = p.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(escaped, 'i');
    const matchingUsers = await collection('users')
      .find({ username: rx }, { projection: { id: 1 } })
      .toArray();
    const userIds = matchingUsers.map((u: any) => u.id);
    filter.$or = [
      { reason: rx },
      ...(userIds.length ? [{ userId: { $in: userIds } }] : []),
    ];
  }

  const ledgers = collection('virtual_points_ledger');
  const total = await ledgers.countDocuments(filter);
  const rows = await ledgers.find(filter)
    .sort({ id: -1 })
    .skip(offsetOf(p))
    .limit(p.pageSize)
    .toArray();

  const userIds = [...new Set(rows.map((x: any) => x.userId))];
  const adminIds = [...new Set(rows.map((x: any) => x.adminId).filter((x: any) => x != null))];

  const [userDocs, adminDocs] = await Promise.all([
    collection('users').find(
      { id: { $in: userIds } },
      { projection: { id: 1, username: 1 } }
    ).toArray(),
    collection('admins').find(
      { id: { $in: adminIds } },
      { projection: { id: 1, name: 1 } }
    ).toArray(),
  ]);

  const userMap = new Map(userDocs.map((u: any) => [u.id, u.username]));
  const adminMap = new Map(adminDocs.map((a: any) => [a.id, a.name]));

  res.json(paged(rows.map((x: any) => ({
    id: x.id,
    user_id: x.userId,
    username: userMap.get(x.userId) ?? null,
    kind: x.kind,
    amount: x.amount,
    balance_after: x.balanceAfter,
    reason: x.reason,
    created_at: x.createdAt,
    admin_name: adminMap.get(x.adminId) ?? null,
  })), total, p));
});

r.post('/points/adjust', can('points.adjust'), async (req, res) => {
  const b = z.object({
    userId: z.number().int().positive(),
    type: z.enum(['award', 'deduct']),
    amount: z.number().int().min(1).max(1_000_000),
    reason: z.string().trim().min(3).max(500),
  }).parse(req.body);
  res.status(201).json(await adjustPoints(req, b.userId, b));
});

/* Coupons - MongoDB */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const autoCode = () => 'PROMO-' + Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

const CouponBody = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{4,32}$/, '4-32 characters: A-Z, 0-9, _ or -').optional(),
  description: plainText(1, 200).nullable().optional(),
  points: z.number().int().min(1).max(100000),
  expiresAt: z.iso.datetime().nullable().optional(),
  maxRedemptions: z.number().int().min(1).nullable().optional(),
  perUserLimit: z.number().int().min(1).max(100).default(1),
});

const couponAdminView = (c: any) => ({
  ...c,
  expires_at: c.expiresAt ?? null,
  max_redemptions: c.maxRedemptions ?? null,
  per_user_limit: c.perUserLimit,
  redeemed_count: c.redeemedCount ?? 0,
  created_at: c.createdAt,
  updated_at: c.updatedAt,
  deleted_at: c.deletedAt ?? null,
  effective_status: c.expiresAt && new Date(c.expiresAt) <= new Date() ? 'expired' : c.status,
});

r.get('/coupons', can('coupons.read'), async (req, res) => {
  const p = pageQ.extend({
    status: z.enum(['active', 'paused', 'expired']).optional(),
    search: z.string().max(40).optional(),
  }).parse(req.query);

  const filter: any = { deletedAt: null };

  if (p.search) {
    const escaped = p.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.code = new RegExp(escaped, 'i');
  }

  if (p.status === 'expired') {
    filter.expiresAt = { $ne: null, $lte: new Date() };
  } else if (p.status) {
    filter.status = p.status;
    filter.$or = [
      { expiresAt: null },
      { expiresAt: { $gt: new Date() } },
    ];
  }

  const coupons = collection('coupons');
  const total = await coupons.countDocuments(filter);
  const items = await coupons.find(filter)
    .sort({ id: -1 })
    .skip(offsetOf(p))
    .limit(p.pageSize)
    .toArray();

  res.json(paged(items.map(couponAdminView), total, p));
});

r.post('/coupons', can('coupons.write'), async (req, res) => {
  const b = CouponBody.parse(req.body);
  if (b.expiresAt && new Date(b.expiresAt) <= new Date()) {
    throw conflict('Expiry must be in the future', 'BAD_EXPIRY');
  }

  const coupons = collection('coupons');
  let c: any = null;

  for (let i = 0; i < 5 && !c; i++) {
    const code = b.code ?? autoCode();
    try {
      const now = new Date();
      c = {
        id: await nextId('coupons'),
        code,
        description: b.description ?? null,
        points: b.points,
        status: 'active',
        expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
        maxRedemptions: b.maxRedemptions ?? null,
        perUserLimit: b.perUserLimit,
        redeemedCount: 0,
        createdBy: req.admin!.id,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      await coupons.insertOne(c);
    } catch (e: any) {
      c = null;
      if (e.code !== 11000 || b.code) {
        if (e.code === 11000) throw conflict('Coupon code already exists', 'COUPON_EXISTS');
        throw e;
      }
    }
  }

  if (!c) throw conflict('Could not generate a unique coupon code', 'COUPON_EXISTS');

  await audit(req, 'coupon.create', { type: 'coupon', id: c.id }, { code: c.code, points: c.points });
  res.status(201).json(couponAdminView(c));
});

r.patch('/coupons/:id', can('coupons.write'), async (req, res) => {
  const id = idParam(req);
  const b = CouponBody.omit({ code: true }).partial().parse(req.body);

  if (b.expiresAt && new Date(b.expiresAt) <= new Date()) {
    throw conflict('Expiry must be in the future', 'BAD_EXPIRY');
  }

  const set: any = { updatedAt: new Date() };
  if ('description' in b) set.description = b.description;
  if (b.points !== undefined) set.points = b.points;
  if ('expiresAt' in b) set.expiresAt = b.expiresAt ? new Date(b.expiresAt) : null;
  if ('maxRedemptions' in b) set.maxRedemptions = b.maxRedemptions;
  if (b.perUserLimit !== undefined) set.perUserLimit = b.perUserLimit;

  const coupons = collection('coupons');
  const result = await coupons.updateOne({ id, deletedAt: null }, { $set: set });
  if (!result.matchedCount) throw notFound('Coupon not found');

  const c = await coupons.findOne({ id });
  await audit(req, 'coupon.edit', { type: 'coupon', id }, b);
  res.json(couponAdminView(c));
});

r.post('/coupons/:id/status', can('coupons.write'), async (req, res) => {
  const id = idParam(req);
  const { action } = z.object({ action: z.enum(['pause', 'activate']) }).parse(req.body);

  const coupons = collection('coupons');
  const result = await coupons.updateOne(
    { id, deletedAt: null },
    { $set: { status: action === 'pause' ? 'paused' : 'active', updatedAt: new Date() } }
  );
  if (!result.matchedCount) throw notFound('Coupon not found');

  const c = await coupons.findOne({ id });
  await audit(req, `coupon.${action}`, { type: 'coupon', id });
  res.json(couponAdminView(c));
});

r.delete('/coupons/:id', can('coupons.write'), async (req, res) => {
  const id = idParam(req);
  const result = await collection('coupons').updateOne(
    { id, deletedAt: null },
    { $set: { deletedAt: new Date(), status: 'paused', updatedAt: new Date() } }
  );
  if (!result.matchedCount) throw notFound('Coupon not found');

  await audit(req, 'coupon.delete', { type: 'coupon', id });
  res.json({ ok: true });
});

r.get('/coupons/redemptions', can('coupons.read'), async (req, res) => {
  const p = pageQ.extend({ couponId: z.coerce.number().int().optional() }).parse(req.query);
  const redemptions = collection('coupon_redemptions');
  const filter: any = {};
  if (p.couponId !== undefined) filter.couponId = p.couponId;

  const total = await redemptions.countDocuments(filter);
  const rows = await redemptions.find(filter)
    .sort({ id: -1 })
    .skip(offsetOf(p))
    .limit(p.pageSize)
    .toArray();

  const couponIds = [...new Set(rows.map((x: any) => x.couponId))];
  const userIds = [...new Set(rows.map((x: any) => x.userId))];

  const [coupons, users] = await Promise.all([
    collection('coupons').find({ id: { $in: couponIds } }).toArray(),
    collection('users').find({ id: { $in: userIds } }).toArray(),
  ]);

  const couponMap = new Map(coupons.map((c: any) => [c.id, c]));
  const userMap = new Map(users.map((u: any) => [u.id, u]));

  const items = rows.map((x: any) => {
    const c: any = couponMap.get(x.couponId);
    const u: any = userMap.get(x.userId);
    return {
      id: x.id,
      created_at: x.createdAt,
      points: x.points,
      code: c?.code ?? '',
      user_id: x.userId,
      username: u?.username ?? '',
    };
  });

  res.json(paged(items, total, p));
});


/* Reports */
r.get('/reports/:type', can('reports.read'), async (req, res) => {
  const type = z.enum(REPORT_TYPES).parse(req.params.type);
  const b = ReportQ.parse(req.query);
  const rep = await buildReport(type, b);
  const name = `${type}-${new Date().toISOString().slice(0, 10)}`;
  if (b.format === 'json') {
    const p = pageQ.parse(req.query);
    return void res.json({ ...rep, rows: rep.rows.slice(offsetOf(p), offsetOf(p) + p.pageSize), page: p.page, pageSize: p.pageSize, total: rep.rows.length, generatedAt: new Date().toISOString() });
  }
  await audit(req, 'report.export', { type: 'report', id: type }, { format: b.format, rows: rep.rows.length, filters: rep.filters });
  if (b.format === 'csv') return void res.type('text/csv').attachment(`${name}.csv`).send(toCsv(rep));
  if (b.format === 'xlsx') return void res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`${name}.xlsx`).send(await toXlsx(rep));
  res.type('application/pdf').attachment(`${name}.pdf`).send(await toPdf(rep, req.admin!.name));
});

/* Notifications - MongoDB */
r.get('/notifications', can('notifications.write'), async (req, res) => {
  const p = pageQ.parse(req.query);
  const notifications = collection('notifications');
  const filter = { deletedAt: null };

  const total = await notifications.countDocuments(filter);
  const items = await notifications.find(filter)
    .sort({ id: -1 })
    .skip(offsetOf(p))
    .limit(p.pageSize)
    .toArray();

  const userIds = [...new Set(items.map((n: any) => n.userId).filter((id: any) => id != null))];
  const adminIds = [...new Set(items.map((n: any) => n.createdBy).filter((id: any) => id != null))];
  const notificationIds = items.map((n: any) => n.id);

  const [users, admins, readCounts] = await Promise.all([
    userIds.length ? collection('users').find({ id: { $in: userIds } }).toArray() : [],
    adminIds.length ? collection('admins').find({ id: { $in: adminIds } }).toArray() : [],
    notificationIds.length ? collection('notification_reads').aggregate([
      { $match: { notificationId: { $in: notificationIds } } },
      { $group: { _id: '$notificationId', count: { $sum: 1 } } },
    ]).toArray() : [],
  ]);

  const userMap = new Map<number, string>(users.map((u: any) => [u.id, u.username] as [number, string]));
  const adminMap = new Map<number, string>(admins.map((a: any) => [a.id, a.name] as [number, string]));
  const readMap = new Map<number, number>(readCounts.map((x: any) => [x._id, x.count] as [number, number]));

  res.json(paged(items.map((n: any) => ({
    id: n.id,
    type: n.type,
    title: n.title,
    body: n.body,
    user_id: n.userId ?? null,
    username: n.userId == null ? null : userMap.get(n.userId) ?? null,
    expires_at: n.expiresAt ?? null,
    created_at: n.createdAt,
    created_by: adminMap.get(n.createdBy) ?? null,
    read_count: readMap.get(n.id) ?? 0,
  })), total, p));
});

r.post('/notifications', can('notifications.write'), async (req, res) => {
  const b = z.object({
    title: plainText(2, 120),
    body: plainText(2, 1000),
    type: z.enum(['announcement', 'system']).default('announcement'),
    userId: z.number().int().positive().nullable().optional(),
    expiresAt: z.iso.datetime().nullable().optional(),
  }).parse(req.body);

  if (b.expiresAt && new Date(b.expiresAt) <= new Date()) {
    throw conflict('Expiry must be in the future', 'BAD_EXPIRY');
  }

  if (b.userId != null && !(await collection('users').findOne({ id: b.userId, deletedAt: null }))) {
    throw notFound('User not found');
  }

  const now = new Date();
  const n: any = {
    id: await nextId('notifications'),
    userId: b.userId ?? null,
    type: b.type,
    title: b.title,
    body: b.body,
    createdBy: req.admin!.id,
    expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
    createdAt: now,
    deletedAt: null,
  };

  await collection('notifications').insertOne(n);
  await audit(req, 'notification.create', { type: 'notification', id: n.id }, {
    title: b.title,
    userId: b.userId ?? 'all',
  });

  res.status(201).json({
    id: n.id,
    type: n.type,
    title: n.title,
    body: n.body,
    userId: n.userId,
    expiresAt: n.expiresAt,
    createdAt: n.createdAt,
    createdBy: n.createdBy,
  });
});

r.delete('/notifications/:id', can('notifications.write'), async (req, res) => {
  const id = idParam(req);
  const result = await collection('notifications').updateOne(
    { id, deletedAt: null },
    { $set: { deletedAt: new Date() } },
  );
  if (!result.matchedCount) throw notFound('Notification not found');

  await audit(req, 'notification.delete', { type: 'notification', id });
  res.json({ ok: true });
});

/* Support tickets - MongoDB */
r.get('/tickets', can('tickets.read'), async (req, res) => {
  const p = pageQ.extend({
    status: z.enum(['open', 'pending', 'resolved', 'closed']).optional(),
    priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
    search: z.string().max(80).optional(),
  }).parse(req.query);

  const filter: any = {};
  if (p.status) filter.status = p.status;
  if (p.priority) filter.priority = p.priority;

  if (p.search) {
    const escaped = p.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const userDocs = await collection('users')
      .find({ username: new RegExp(escaped, 'i') }, { projection: { id: 1 } })
      .toArray();

    filter.$or = [
      { subject: new RegExp(escaped, 'i') },
      ...(userDocs.length ? [{ userId: { $in: userDocs.map((u: any) => u.id) } }] : []),
    ];
  }

  const tickets = collection('support_tickets');
  const total = await tickets.countDocuments(filter);
  const rows = await tickets.find(filter)
    .sort({ updatedAt: -1, id: -1 })
    .skip(offsetOf(p))
    .limit(p.pageSize)
    .toArray();

  const userIds = [...new Set(rows.map((t: any) => t.userId))];
  const adminIds = [...new Set(rows.map((t: any) => t.assignedAdminId).filter((id: any) => id != null))];

  const [users, admins] = await Promise.all([
    userIds.length ? collection('users').find({ id: { $in: userIds } }).toArray() : [],
    adminIds.length ? collection('admins').find({ id: { $in: adminIds } }).toArray() : [],
  ]);

  const userMap = new Map<number, string>(users.map((u: any) => [u.id, u.username] as [number, string]));
  const adminMap = new Map<number, string>(admins.map((a: any) => [a.id, a.name] as [number, string]));

  res.json(paged(rows.map((t: any) => ({
    id: t.id,
    user_id: t.userId,
    username: userMap.get(t.userId) ?? null,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    assigned_admin_id: t.assignedAdminId ?? null,
    assigned_to: t.assignedAdminId == null ? null : adminMap.get(t.assignedAdminId) ?? null,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
  })), total, p));
});

r.get('/tickets/:id', can('tickets.read'), async (req, res) => {
  const id = idParam(req);
  const t: any = await collection('support_tickets').findOne({ id });
  if (!t) throw notFound('Ticket not found');

  const [user, messages, assignedAdmin] = await Promise.all([
    collection('users').findOne({ id: t.userId }),
    collection('ticket_messages').find({ ticketId: t.id }).sort({ id: 1 }).toArray(),
    t.assignedAdminId != null ? collection('admins').findOne({ id: t.assignedAdminId }) : null,
  ]);

  const adminIds = [...new Set(messages.map((m: any) => m.adminId).filter((id: any) => id != null))];
  const messageAdmins = adminIds.length
    ? await collection('admins').find({ id: { $in: adminIds } }).toArray()
    : [];
  const adminMap = new Map<number, string>(messageAdmins.map((a: any) => [a.id, a.name] as [number, string]));

  res.json({
    id: t.id,
    user_id: t.userId,
    username: user?.username ?? null,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    assigned_admin_id: t.assignedAdminId ?? null,
    assigned_to: assignedAdmin?.name ?? null,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
    messages: messages.map((m: any) => ({
      id: m.id,
      author_type: m.authorType,
      body: m.body,
      created_at: m.createdAt,
      admin_name: m.adminId != null ? adminMap.get(m.adminId) ?? null : null,
    })),
  });
});

r.post('/tickets/:id/messages', can('tickets.write'), async (req, res) => {
  const id = idParam(req);
  const { message } = z.object({ message: plainText(1, 4000) }).parse(req.body);
  const t: any = await collection('support_tickets').findOne({ id });
  if (!t) throw notFound('Ticket not found');

  const now = new Date();
  const messageId = await nextId('ticket_messages');
  const notificationId = await nextId('notifications');

  await withMongoTransaction(async (session) => {
    await collection('ticket_messages').insertOne({
      id: messageId,
      ticketId: id,
      authorType: 'admin',
      userId: null,
      adminId: req.admin!.id,
      body: message,
      createdAt: now,
    }, { session });

    await collection('support_tickets').updateOne(
      { id },
      { $set: { status: 'pending', assignedAdminId: t.assignedAdminId ?? req.admin!.id, updatedAt: now } },
      { session },
    );

    await collection('notifications').insertOne({
      id: notificationId,
      userId: t.userId,
      type: 'support',
      title: `Re: ${t.subject}`.slice(0, 120),
      body: 'Support replied to your ticket.',
      createdBy: req.admin!.id,
      expiresAt: null,
      createdAt: now,
      deletedAt: null,
    }, { session });
  });

  await audit(req, 'ticket.reply', { type: 'ticket', id }, { messageId });
  emitActivity('ticket');
  res.status(201).json({ ok: true });
});

r.patch('/tickets/:id', can('tickets.write'), async (req, res) => {
  const id = idParam(req);
  const b = z.object({
    status: z.enum(['open', 'pending', 'resolved', 'closed']).optional(),
    priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
    assignedAdminId: z.number().int().positive().nullable().optional(),
  }).parse(req.body);

  if (b.assignedAdminId != null) {
    const admin = await collection('admins').findOne({ id: b.assignedAdminId, status: 'active' });
    if (!admin) throw notFound('Assigned admin not found');
  }

  const set: any = { updatedAt: new Date() };
  if (b.status !== undefined) set.status = b.status;
  if (b.priority !== undefined) set.priority = b.priority;
  if ('assignedAdminId' in b) set.assignedAdminId = b.assignedAdminId ?? null;

  const result = await collection('support_tickets').updateOne({ id }, { $set: set });
  if (!result.matchedCount) throw notFound('Ticket not found');

  const t: any = await collection('support_tickets').findOne({ id });
  const assigned = t.assignedAdminId != null
    ? await collection('admins').findOne({ id: t.assignedAdminId })
    : null;

  await audit(req, 'ticket.update', { type: 'ticket', id }, b);
  res.json({
    id: t.id,
    user_id: t.userId,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    assigned_admin_id: t.assignedAdminId ?? null,
    assigned_to: assigned?.name ?? null,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
  });
});

/* Activity logs - MongoDB */
r.get('/logs', can('logs.read'), async (req, res) => {
  const p = pageQ.extend({
    adminId: z.coerce.number().int().optional(),
    action: z.string().max(60).optional(),
    targetType: z.string().max(30).optional(),
    targetId: z.string().max(30).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).parse(req.query);

  const filter: any = {};
  if (p.adminId !== undefined) filter.adminId = p.adminId;
  if (p.action) filter.action = { $regex: p.action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  if (p.targetType) filter.targetType = p.targetType;
  if (p.targetId) filter.targetId = p.targetId;

  if (p.from || p.to) {
    filter.createdAt = {};
    if (p.from) filter.createdAt.$gte = new Date(`${p.from}T00:00:00.000Z`);
    if (p.to) filter.createdAt.$lt = new Date(`${p.to}T00:00:00.000Z`);
    if (p.to) filter.createdAt.$lt = new Date(new Date(`${p.to}T00:00:00.000Z`).getTime() + 86400000);
  }

  const logs = collection('admin_activity_logs');
  const total = await logs.countDocuments(filter);
  const rows = await logs.find(filter)
    .sort({ id: -1 })
    .skip(offsetOf(p))
    .limit(p.pageSize)
    .toArray();

  const adminIds = [...new Set(rows.map((l: any) => l.adminId).filter((id: any) => id != null))];
  const admins = adminIds.length
    ? await collection('admins').find({ id: { $in: adminIds } }).toArray()
    : [];
  const adminMap = new Map<number, string>(admins.map((a: any) => [a.id, a.name] as [number, string]));

  res.json(paged(rows.map((l: any) => ({
    id: l.id,
    admin_id: l.adminId,
    admin_name: l.adminId == null ? null : adminMap.get(l.adminId) ?? null,
    action: l.action,
    target_type: l.targetType,
    target_id: l.targetId,
    details: l.details,
    ip: l.ip,
    created_at: l.createdAt,
  })), total, p));
});
/* Settings */
const GROUPS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, v]) => [k, v.group]));
r.get('/settings', can('settings.read'), async (_req, res) => res.json({ settings: await getSettings(), groups: GROUPS }));
r.put('/settings', can('settings.write'), async (req, res) => {
  const shape = Object.fromEntries(
    Object.entries(SETTING_DEFS).map(([k, v]) => [k, v.schema.optional()])
  );
  const b = z.object(shape).strict().parse(req.body);
  const before = await getSettings();

  const now = new Date();
  const settings = collection('app_settings');

  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;

    await settings.updateOne(
      { key: k },
      {
        $set: {
          value: v,
          updatedBy: req.admin!.id,
          updatedAt: now,
        },
        $setOnInsert: { key: k },
      },
      { upsert: true },
    );
  }

  await audit(
    req,
    'settings.update',
    { type: 'settings', id: 'app' },
    {
      before: Object.fromEntries(
        Object.keys(b).map((k) => [k, (before as any)[k]])
      ),
      after: b,
    },
  );

  await invalidateSettings();
  await invalidate('analytics');

  res.json({ settings: await getSettings() });
});
export default r;
