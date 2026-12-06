import { Router } from 'express';
import { z } from 'zod';
import { collection, withMongoTransaction } from '../../db/mongo.js';
import { notFound } from '../../lib/errors.js';
import { emitActivity } from '../../lib/events.js';
import { idParam, offsetOf, paged, pageQ } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import { audit } from '../../services/audit.js';
import { batchCode } from '../../services/bids.js';
import { applyPoints } from '../../services/points.js';
import { settleThrottled } from '../../services/bidSettlement.js';

const r = Router();

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const filterQ = z.object({
  marketId: z.coerce.number().int().positive().optional(),
  gameType: z.string().max(40).optional(),
  session: z.enum(['open', 'close']).optional(),
  status: z.enum(['pending', 'won', 'lost']).optional(),
  userId: z.coerce.number().int().positive().optional(),
  number: z.string().trim().max(12).optional(),
  from: date.optional(), // IST calendar day
  to: date.optional(),
});

function buildFilter(q: z.infer<typeof filterQ>) {
  const f: any = {};
  if (q.marketId) f.marketId = q.marketId;
  if (q.gameType) f.gameType = q.gameType;
  if (q.session) f.session = q.session;
  if (q.status) f.status = q.status;
  if (q.userId) f.userId = q.userId;
  if (q.number) f.number = q.number.toLowerCase();
  if (q.from || q.to) {
    f.createdAt = {};
    if (q.from) f.createdAt.$gte = new Date(`${q.from}T00:00:00+05:30`);
    if (q.to) f.createdAt.$lte = new Date(`${q.to}T23:59:59.999+05:30`);
  }
  return f;
}

/** Every individual bid: which user, which market, which game, which number, how many points. */
r.get('/', can('predictions.read'), async (req, res) => {
  const q = pageQ.merge(filterQ).parse(req.query);
  await settleThrottled();
  const filter = buildFilter(q);

  const [total, docs] = await Promise.all([
    collection('market_bids').countDocuments(filter),
    collection('market_bids').find(filter).sort({ createdAt: -1, id: -1 }).skip(offsetOf(q)).limit(q.pageSize).toArray(),
  ]);

  const users = await collection('users')
    .find({ id: { $in: [...new Set(docs.map((d: any) => d.userId))] } }, { projection: { id: 1, username: 1 } })
    .toArray();
  const name = new Map(users.map((u: any) => [u.id, u.username]));

  res.json(paged(docs.map((b: any) => ({
    id: b.id,
    batch_code: batchCode(b.batchId),
    user_id: b.userId,
    username: name.get(b.userId) ?? null,
    market_id: b.marketId,
    market_name: b.marketName,
    game_type: b.gameType,
    game_label: b.gameLabel,
    session: b.session,
    number: b.number,
    points: b.points,
    status: b.status,
    result: b.result ?? null,
    /** won: points paid to the user · lost: the points the user lost · pending: 0 */
    won_points: b.status === 'won' ? (b.pointsAwarded ?? 0) : 0,
    lost_points: b.status === 'lost' ? b.points : 0,
    rate: b.rateStake && b.rateReward ? { stake: b.rateStake, reward: b.rateReward } : null,
    settled_at: b.settledAt ?? null,
    created_at: b.createdAt,
  })), total, q));
});

/** Totals per market and per number (the "kis market me kis number pe" view). */
r.get('/summary', can('predictions.read'), async (req, res) => {
  await settleThrottled();
  const filter = buildFilter(filterQ.parse(req.query));
  const bids = collection('market_bids');

  // won_points = points PAID to winners · lost_points = stakes of lost bids · pending_points = stakes still waiting
  const outcome = {
    wonPoints: { $sum: { $cond: [{ $eq: ['$status', 'won'] }, { $ifNull: ['$pointsAwarded', 0] }, 0] } },
    lostPoints: { $sum: { $cond: [{ $eq: ['$status', 'lost'] }, '$points', 0] } },
    pendingPoints: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, '$points', 0] } },
    wonBids: { $sum: { $cond: [{ $eq: ['$status', 'won'] }, 1, 0] } },
    lostBids: { $sum: { $cond: [{ $eq: ['$status', 'lost'] }, 1, 0] } },
  };

  const [totals, markets, numbers] = await Promise.all([
    bids.aggregate([
      { $match: filter },
      { $group: { _id: null, bids: { $sum: 1 }, points: { $sum: '$points' }, users: { $addToSet: '$userId' }, ...outcome } },
    ]).toArray(),
    bids.aggregate([
      { $match: filter },
      { $group: { _id: { id: '$marketId', name: '$marketName' }, bids: { $sum: 1 }, points: { $sum: '$points' }, ...outcome } },
      { $sort: { points: -1 } },
    ]).toArray(),
    bids.aggregate([
      { $match: filter },
      {
        $group: {
          _id: { id: '$marketId', name: '$marketName', game: '$gameType', label: '$gameLabel', session: '$session', number: '$number' },
          bids: { $sum: 1 },
          points: { $sum: '$points' },
          ...outcome,
        },
      },
      { $sort: { '_id.name': 1, points: -1 } },
      { $limit: 2000 },
    ]).toArray(),
  ]);

  res.json({
    totals: {
      bids: totals[0]?.bids ?? 0, points: totals[0]?.points ?? 0, users: totals[0]?.users?.length ?? 0,
      won_points: totals[0]?.wonPoints ?? 0, lost_points: totals[0]?.lostPoints ?? 0, pending_points: totals[0]?.pendingPoints ?? 0,
      won_bids: totals[0]?.wonBids ?? 0, lost_bids: totals[0]?.lostBids ?? 0,
    },
    markets: markets.map((m: any) => ({ market_id: m._id.id, market_name: m._id.name, bids: m.bids, points: m.points, won_points: m.wonPoints, lost_points: m.lostPoints, pending_points: m.pendingPoints })),
    numbers: numbers.map((n: any) => ({
      market_id: n._id.id, market_name: n._id.name, game_type: n._id.game, game_label: n._id.label,
      session: n._id.session, number: n._id.number, bids: n.bids, points: n.points, won_points: n.wonPoints, lost_points: n.lostPoints,
    })),
  });
});

/**
 * Delete ONE bid (admin).
 *  - pending : the stake is refunded to the user's wallet in the same transaction (otherwise the points would just vanish).
 *  - won/lost: only the history row is removed. Wallet and ledger are NOT touched, so balances stay exactly as they are.
 * A reason is required and is written to the audit log.
 */
r.delete('/:id', can('predictions.manage'), async (req, res) => {
  const id = idParam(req);
  const { reason } = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body ?? {});

  const out = await withMongoTransaction(async (s) => {
    const bid: any = await collection('market_bids').findOneAndDelete({ id }, { session: s });
    if (!bid) throw notFound('Bid not found');
    let refunded = 0;
    if (bid.status === 'pending') {
      await applyPoints(s, {
        userId: bid.userId, kind: 'stake_refund', amount: bid.points,
        reason: `Bid removed by admin · ${bid.marketName} · ${bid.gameLabel} · ${bid.number}`,
        refType: 'market_bid', refId: bid.id,
      });
      refunded = bid.points;
    }
    return { bid, refunded };
  });

  await audit(req, 'bid.delete', { type: 'bid', id }, {
    reason, userId: out.bid.userId, market: out.bid.marketName, game: out.bid.gameLabel, number: out.bid.number,
    points: out.bid.points, status: out.bid.status, refunded: out.refunded,
  });
  emitActivity('predictions');
  res.json({ ok: true, deletedId: id, refunded: out.refunded });
});

export default r;