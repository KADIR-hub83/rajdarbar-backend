import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { collection, nextId, withMongoTransaction } from '../db/mongo.js';
import { conflict, notFound } from '../lib/errors.js';
import { idParam, offsetOf, paged, pageQ, plainText } from '../lib/http.js';
import { emitActivity } from '../lib/events.js';
import { redeemLimiter } from '../middleware/limits.js';
import { FAIRNESS, openRoundIfNeeded, placePrediction, withDefaults } from '../services/games.js';
import { applyPoints } from '../services/points.js';
import { touchActivity } from '../services/sessions.js';
import { accountView } from './me.js';

const r = Router();

const dayKey = (date: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: env.APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

function startOfDay(key: string) {
  const [year, month, day] = key.split('-').map(Number);
  const target = Date.UTC(year, month - 1, day);
  let guess = target;

  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: env.APP_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(guess));

    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const localAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    guess += target - localAsUtc;
  }

  return new Date(guess);
}

function nextDayKey(key: string) {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + 1));
  return date.toISOString().slice(0, 10);
}

function lastDays(count: number, todayKey: string) {
  const [y, m, d] = todayKey.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  return Array.from({ length: count }, (_, i) => {
    const date = new Date(base);
    date.setUTCDate(date.getUTCDate() - (count - 1 - i));
    return date.toISOString().slice(0, 10);
  });
}

function activeNotificationFilter(now: Date) {
  return {
    deletedAt: null,
    $and: [{ $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] }],
  };
}

async function predictionRows(items: any[]) {
  if (!items.length) return [];

  const gameIds = [...new Set(items.map((p) => p.gameId))];
  const roundIds = [...new Set(items.map((p) => p.roundId))];
  const predictionIds = items.map((p) => p.id);

  const [games, results, rounds] = await Promise.all([
    collection('games').find({ id: { $in: gameIds } }).toArray(),
    collection('prediction_results').find({ predictionId: { $in: predictionIds } }).toArray(),
    collection('game_rounds').find({ id: { $in: roundIds } }).toArray(),
  ]);

  const gameMap = new Map(games.map((g) => [g.id, g]));
  const resultMap = new Map(results.map((x) => [x.predictionId, x]));
  const roundMap = new Map(rounds.map((x) => [x.id, x]));

  return items.map((p) => {
    const game = gameMap.get(p.gameId);
    const result = resultMap.get(p.id);
    const round = roundMap.get(p.roundId);

    return {
      id: p.id,
      prediction_code: `PRD-${String(p.id).padStart(8, '0')}`,
      created_at: p.createdAt,
      type: p.type,
      choice: p.choice,
      points_staked: p.pointsStaked,
      status: p.status,
      game_id: p.gameId,
      game_name: game?.name ?? null,
      round_id: p.roundId,
      outcome: result?.outcome ?? null,
      points_awarded: result?.pointsAwarded ?? null,
      result_number: result?.resultNumber ?? null,
      resulted_at: result?.createdAt ?? null,
      commitment: round?.commitment ?? null,
      seed: round?.status === 'settled' ? round.seed : null,
    };
  });
}

/* ── Home dashboard ── */
r.get('/home', async (req, res) => {
  const uid = req.user!.id;
  await touchActivity(uid, req.user!.sid);

  const now = new Date();
  const todayKey = dayKey(now);
  const days = lastDays(7, todayKey);
  const todayStart = startOfDay(todayKey);
  const tomorrowStart = startOfDay(nextDayKey(todayKey));
  const weekStart = startOfDay(days[0]);

  const user = await collection('users').findOne(
    { id: uid },
    { projection: { createdAt: 1 } }
  );
  const userCreatedAt = user?.createdAt ?? new Date(0);

  const [
    account,
    todayPredictions,
    todayWins,
    weeklyPredictions,
    recent,
    announcements,
    notifications,
    reads,
    games,
    activity,
  ] = await Promise.all([
    accountView(uid),

    collection('predictions').find({
      userId: uid,
      createdAt: { $gte: todayStart, $lt: tomorrowStart },
    }).toArray(),

    collection('virtual_points_ledger').aggregate([
      {
        $match: {
          userId: uid,
          kind: 'game_win',
          createdAt: { $gte: todayStart, $lt: tomorrowStart },
        },
      },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]).toArray(),

    collection('predictions').find({
      userId: uid,
      createdAt: { $gte: weekStart, $lt: tomorrowStart },
    }).toArray(),

    collection('predictions').find({ userId: uid })
      .sort({ id: -1 }).limit(5).toArray(),

    collection('notifications').find({
      userId: null,
      type: 'announcement',
      ...activeNotificationFilter(now),
    }).sort({ id: -1 }).limit(5).toArray(),

    collection('notifications').find({
      ...activeNotificationFilter(now),
      $or: [{ userId: uid }, { userId: null }],
      createdAt: { $gte: userCreatedAt },
    }).toArray(),

    collection('notification_reads').find({ userId: uid }).toArray(),

    collection('games').find({
      status: 'active',
      deletedAt: null,
    }).sort({ id: 1 }).toArray(),

    collection('user_activity_days').findOne({ userId: uid, day: todayKey }),
  ]);

  if (!account) throw notFound('Account not found');

  const weekMap = new Map<string, number>();
  for (const d of days) weekMap.set(d, 0);

  for (const p of weeklyPredictions) {
    const key = dayKey(new Date(p.createdAt));
    if (weekMap.has(key)) weekMap.set(key, (weekMap.get(key) ?? 0) + 1);
  }

  const readIds = new Set(reads.map((x) => x.notificationId));
  const unread = notifications.filter((n) => !readIds.has(n.id)).length;

  const gameIds = games.map((g) => g.id);
  const [categories, openRounds] = await Promise.all([
    collection('game_categories').find({
      id: { $in: games.map((g) => g.categoryId).filter((id: any) => id != null) },
    }).toArray(),
    collection('game_rounds').find({
      gameId: { $in: gameIds },
      status: 'open',
    }).toArray(),
  ]);

  const categoryMap = new Map(categories.map((c) => [c.id, c.name]));
  const roundMap = new Map(openRounds.map((round) => [round.gameId, round]));

  const recentPredictions = await predictionRows(recent);

  res.json({
    account,
    accountStatus: account.status,
    today: {
      predictions: todayPredictions.length,
      points_used: todayPredictions.reduce((sum, p) => sum + p.pointsStaked, 0),
      points_won: todayWins[0]?.total ?? 0,
      usageSeconds: activity?.seconds ?? 0,
    },
    last7Days: days.map((date) => ({
      date,
      predictions: weekMap.get(date) ?? 0,
    })),
    recentPredictions,
    announcements: announcements.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      created_at: n.createdAt,
    })),
    unreadNotifications: unread,
    games: games.map((g) => ({
      id: g.id,
      name: g.name,
      slug: g.slug,
      description: g.description,
      category: categoryMap.get(g.categoryId) ?? null,
      next_close: roundMap.get(g.id)?.closesAt ?? null,
    })),
  });
});

/* ── Points ── */
r.get('/points', async (req, res) => {
  const uid = req.user!.id;

  const [account, totals] = await Promise.all([
    collection('virtual_points_accounts').findOne({ userId: uid }),
    collection('virtual_points_ledger').aggregate([
      { $match: { userId: uid } },
      {
        $group: {
          _id: null,
          received: {
            $sum: { $cond: [{ $gt: ['$amount', 0] }, '$amount', 0] },
          },
          used: {
            $sum: { $cond: [{ $eq: ['$kind', 'game_stake'] }, { $abs: '$amount' }, 0] },
          },
          awarded: {
            $sum: { $cond: [{ $eq: ['$kind', 'game_win'] }, '$amount', 0] },
          },
        },
      },
    ]).toArray(),
  ]);

  res.json({
    balance: account?.balance ?? 0,
    totals: totals[0] ?? { received: 0, used: 0, awarded: 0 },
    notice: 'Virtual points are free, non-redeemable, non-transferable and have no cash value.',
  });
});

r.get('/points/ledger', async (req, res) => {
  const p = pageQ.extend({ kind: z.string().optional() }).parse(req.query);
  const uid = req.user!.id;
  const filter = { userId: uid, ...(p.kind ? { kind: p.kind } : {}) };

  const [total, items] = await Promise.all([
    collection('virtual_points_ledger').countDocuments(filter),
    collection('virtual_points_ledger').find(filter)
      .sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray(),
  ]);

  res.json(paged(items.map((x) => ({
    id: x.id,
    kind: x.kind,
    amount: x.amount,
    balance_after: x.balanceAfter,
    reason: x.reason,
    created_at: x.createdAt,
  })), total, p));
});

/* ── Games ── */
r.get('/games', async (_req, res) => {
  const games = await collection('games').find({
    status: 'active',
    deletedAt: null,
  }).sort({ id: 1 }).toArray();

  const [categories, rounds] = await Promise.all([
    collection('game_categories').find({
      id: { $in: games.map((g) => g.categoryId).filter((id: any) => id != null) },
    }).toArray(),
    collection('game_rounds').find({
      gameId: { $in: games.map((g) => g.id) },
      status: 'open',
    }).toArray(),
  ]);

  const categoryMap = new Map(categories.map((c) => [c.id, c.name]));
  const roundMap = new Map(rounds.map((x) => [x.gameId, x]));

  res.json({
    items: games.map((g) => {
      const round = roundMap.get(g.id);
      return {
        id: g.id,
        name: g.name,
        slug: g.slug,
        description: g.description,
        config: withDefaults(g.config),
        category: categoryMap.get(g.categoryId) ?? null,
        open_round: round ? {
          id: round.id,
          closes_at: round.closesAt,
          commitment: round.commitment,
        } : null,
      };
    }),
  });
});

r.get('/games/:id', async (req, res) => {
  const id = idParam(req);
  const g = await collection('games').findOne({
    id,
    deletedAt: null,
    status: { $in: ['active', 'paused'] },
  });
  if (!g) throw notFound('Game not found');

  // Ensure an open round exists when the game is active and within its configured window.
  await openRoundIfNeeded(id);

  const [category, open, past] = await Promise.all([
    g.categoryId ? collection('game_categories').findOne({ id: g.categoryId }) : null,
    collection('game_rounds').findOne({ gameId: id, status: 'open' }),
    collection('game_rounds').find({
      gameId: id,
      status: { $ne: 'open' },
    }).sort({ id: -1 }).limit(20).toArray(),
  ]);

  res.json({
    id: g.id,
    name: g.name,
    slug: g.slug,
    description: g.description,
    rules: g.rules,
    status: g.status,
    config: withDefaults(g.config),
    category: category?.name ?? null,
    openRound: open ? {
      id: open.id,
      opens_at: open.opensAt,
      closes_at: open.closesAt,
      commitment: open.commitment,
    } : null,
    pastRounds: past.map((round) => ({
      id: round.id,
      closes_at: round.closesAt,
      status: round.status,
      commitment: round.commitment,
      seed: round.status === 'settled' ? round.seed : null,
      result_number: round.resultNumber ?? null,
      settled_at: round.settledAt ?? null,
    })),
    fairness: FAIRNESS,
  });
});

r.post('/games/:id/predict', async (req, res) => {
  const b = z.object({
    type: z.enum(['exact', 'parity']),
    choice: z.string().trim().min(1).max(5),
    points: z.number().int().positive(),
  }).parse(req.body);

  const p = await placePrediction(req.user!.id, idParam(req), b);
  await touchActivity(req.user!.id, req.user!.sid);

  const account = await collection('virtual_points_accounts').findOne(
    { userId: req.user!.id },
    { projection: { balance: 1 } },
  );

  res.status(201).json({
    prediction: {
      ...p,
      prediction_code: `PRD-${String(p.id).padStart(8, '0')}`,
    },
    balance: account?.balance ?? 0,
  });
});

/* ── Predictions ── */
r.get('/predictions', async (req, res) => {
  const p = pageQ.extend({
    status: z.enum(['pending', 'completed', 'cancelled']).optional(),
    gameId: z.coerce.number().int().optional(),
  }).parse(req.query);

  const filter = {
    userId: req.user!.id,
    ...(p.status ? { status: p.status } : {}),
    ...(p.gameId ? { gameId: p.gameId } : {}),
  };

  const [total, items] = await Promise.all([
    collection('predictions').countDocuments(filter),
    collection('predictions').find(filter)
      .sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray(),
  ]);

  res.json(paged(await predictionRows(items), total, p));
});

r.get('/predictions/:id', async (req, res) => {
  const row = await collection('predictions').findOne({
    id: idParam(req),
    userId: req.user!.id,
  });
  if (!row) throw notFound('Prediction not found');

  res.json((await predictionRows([row]))[0]);
});

/* ── Coupons ── */
r.post('/coupons/redeem', redeemLimiter, async (req, res) => {
  const { code } = z.object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{4,32}$/, 'Invalid coupon code'),
  }).parse(req.body);

  const out = await withMongoTransaction(async (session) => {
    const cp = await collection('coupons').findOne(
      { code, deletedAt: null },
      { session },
    );

    const invalid = () => conflict('This coupon is not valid', 'COUPON_INVALID');

    if (!cp || cp.status !== 'active') throw invalid();

    if (cp.expiresAt && new Date(cp.expiresAt) <= new Date()) {
      throw conflict('This coupon has expired', 'COUPON_EXPIRED');
    }

    if (cp.maxRedemptions !== null && cp.redeemedCount >= cp.maxRedemptions) {
      throw conflict('This coupon has been fully redeemed', 'COUPON_EXHAUSTED');
    }

    const mine = await collection('coupon_redemptions').countDocuments(
      { couponId: cp.id, userId: req.user!.id },
      { session },
    );

    if (mine >= cp.perUserLimit) {
      throw conflict('You have already used this coupon', 'COUPON_LIMIT');
    }

    const couponUpdate = await collection('coupons').updateOne(
      {
        id: cp.id,
        status: 'active',
        deletedAt: null,
        ...(cp.maxRedemptions !== null ? { redeemedCount: { $lt: cp.maxRedemptions } } : {}),
      },
      { $inc: { redeemedCount: 1 }, $set: { updatedAt: new Date() } },
      { session },
    );

    if (couponUpdate.modifiedCount !== 1) {
      throw conflict('This coupon has been fully redeemed', 'COUPON_EXHAUSTED');
    }

    const redemptionId = await nextId('coupon_redemptions');
    const redemption = {
      id: redemptionId,
      couponId: cp.id,
      userId: req.user!.id,
      points: cp.points,
      ledgerId: null as number | null,
      createdAt: new Date(),
    };

    await collection('coupon_redemptions').insertOne(redemption, { session });

    const ledgerEntry = await applyPoints(session, {
      userId: req.user!.id,
      kind: 'coupon',
      amount: cp.points,
      refType: 'coupon_redemption',
      refId: redemptionId,
      reason: `Coupon ${cp.code}`,
    });

    await collection('coupon_redemptions').updateOne(
      { id: redemptionId },
      { $set: { ledgerId: ledgerEntry.id } },
      { session },
    );

    return { points: cp.points, balance: ledgerEntry.balanceAfter };
  });

  emitActivity('coupon');
  res.json(out);
});

/* ── Notifications ── */
r.get('/notifications', async (req, res) => {
  const p = pageQ.parse(req.query);
  const uid = req.user!.id;
  const now = new Date();
  const user = await collection('users').findOne(
    { id: uid },
    { projection: { createdAt: 1 } },
  );

  const filter = {
    ...activeNotificationFilter(now),
    $or: [{ userId: uid }, { userId: null }],
    createdAt: { $gte: user?.createdAt ?? new Date(0) },
  };

  const [total, items, reads] = await Promise.all([
    collection('notifications').countDocuments(filter),
    collection('notifications').find(filter)
      .sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray(),
    collection('notification_reads').find({ userId: uid }).toArray(),
  ]);

  const readIds = new Set(reads.map((x) => x.notificationId));

  res.json(paged(items.map((n) => ({
    id: n.id,
    type: n.type,
    title: n.title,
    body: n.body,
    created_at: n.createdAt,
    read: readIds.has(n.id),
  })), total, p));
});

r.post('/notifications/read-all', async (req, res) => {
  const uid = req.user!.id;
  const now = new Date();
  const notifications = await collection('notifications').find({
    ...activeNotificationFilter(now),
    $or: [{ userId: uid }, { userId: null }],
  }).toArray();

  if (notifications.length) {
    await collection('notification_reads').bulkWrite(
      notifications.map((n) => ({
        updateOne: {
          filter: { userId: uid, notificationId: n.id },
          update: { $setOnInsert: { userId: uid, notificationId: n.id, readAt: now } },
          upsert: true,
        },
      })),
    );
  }

  res.json({ ok: true });
});

r.post('/notifications/:id/read', async (req, res) => {
  const uid = req.user!.id;
  const n = await collection('notifications').findOne({
    id: idParam(req),
    $or: [{ userId: uid }, { userId: null }],
  });
  if (!n) throw notFound('Notification not found');

  await collection('notification_reads').updateOne(
    { userId: uid, notificationId: n.id },
    { $setOnInsert: { userId: uid, notificationId: n.id, readAt: new Date() } },
    { upsert: true },
  );

  res.json({ ok: true });
});

/* ── Support ── */
r.post('/support/tickets', async (req, res) => {
  const b = z.object({
    subject: plainText(3, 120),
    message: plainText(3, 4000),
  }).parse(req.body);

  const ticketId = await nextId('support_tickets');
  const messageId = await nextId('ticket_messages');
  const now = new Date();

  const ticket = {
    id: ticketId,
    userId: req.user!.id,
    subject: b.subject,
    status: 'open',
    priority: 'normal',
    assignedAdminId: null,
    createdAt: now,
    updatedAt: now,
  };

  await withMongoTransaction(async (session) => {
    await collection('support_tickets').insertOne(ticket, { session });
    await collection('ticket_messages').insertOne({
      id: messageId,
      ticketId,
      authorType: 'user',
      userId: req.user!.id,
      adminId: null,
      body: b.message,
      createdAt: now,
    }, { session });
  });

  emitActivity('ticket');
  res.status(201).json(ticket);
});

r.get('/support/tickets', async (req, res) => {
  const p = pageQ.parse(req.query);
  const filter = { userId: req.user!.id };

  const [total, items] = await Promise.all([
    collection('support_tickets').countDocuments(filter),
    collection('support_tickets').find(filter)
      .sort({ updatedAt: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray(),
  ]);

  res.json(paged(items.map((t) => ({
    id: t.id,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
  })), total, p));
});

r.get('/support/tickets/:id', async (req, res) => {
  const t = await collection('support_tickets').findOne({
    id: idParam(req),
    userId: req.user!.id,
  });
  if (!t) throw notFound('Ticket not found');

  const messages = await collection('ticket_messages').find({
    ticketId: t.id,
  }).sort({ id: 1 }).toArray();

  res.json({
    id: t.id,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
    messages: messages.map((m) => ({
      id: m.id,
      author_type: m.authorType,
      body: m.body,
      created_at: m.createdAt,
    })),
  });
});

r.post('/support/tickets/:id/messages', async (req, res) => {
  const { message } = z.object({ message: plainText(1, 4000) }).parse(req.body);
  const ticketId = idParam(req);
  const t = await collection('support_tickets').findOne({
    id: ticketId,
    userId: req.user!.id,
  });

  if (!t) throw notFound('Ticket not found');
  if (t.status === 'closed') throw conflict('This ticket is closed', 'TICKET_CLOSED');

  const now = new Date();
  const messageId = await nextId('ticket_messages');

  await withMongoTransaction(async (session) => {
    await collection('ticket_messages').insertOne({
      id: messageId,
      ticketId: t.id,
      authorType: 'user',
      userId: req.user!.id,
      adminId: null,
      body: message,
      createdAt: now,
    }, { session });

    await collection('support_tickets').updateOne(
      { id: t.id, userId: req.user!.id },
      { $set: { status: 'open', updatedAt: now } },
      { session },
    );
  });

  emitActivity('ticket');
  res.status(201).json({ ok: true });
});

export default r;
