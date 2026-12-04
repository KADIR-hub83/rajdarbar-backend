import { Router } from 'express';
import { z } from 'zod';
import { collection } from '../../db/mongo.js';
import { offsetOf, paged, pageQ } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import { batchCode } from '../../services/bids.js';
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
    created_at: b.createdAt,
  })), total, q));
});

/** Totals per market and per number (the "kis market me kis number pe" view). */
r.get('/summary', can('predictions.read'), async (req, res) => {
  await settleThrottled();
  const filter = buildFilter(filterQ.parse(req.query));
  const bids = collection('market_bids');

  const [totals, markets, numbers] = await Promise.all([
    bids.aggregate([
      { $match: filter },
      { $group: { _id: null, bids: { $sum: 1 }, points: { $sum: '$points' }, users: { $addToSet: '$userId' } } },
    ]).toArray(),
    bids.aggregate([
      { $match: filter },
      { $group: { _id: { id: '$marketId', name: '$marketName' }, bids: { $sum: 1 }, points: { $sum: '$points' } } },
      { $sort: { points: -1 } },
    ]).toArray(),
    bids.aggregate([
      { $match: filter },
      {
        $group: {
          _id: { id: '$marketId', name: '$marketName', game: '$gameType', label: '$gameLabel', session: '$session', number: '$number' },
          bids: { $sum: 1 },
          points: { $sum: '$points' },
        },
      },
      { $sort: { '_id.name': 1, points: -1 } },
      { $limit: 2000 },
    ]).toArray(),
  ]);

  res.json({
    totals: { bids: totals[0]?.bids ?? 0, points: totals[0]?.points ?? 0, users: totals[0]?.users?.length ?? 0 },
    markets: markets.map((m: any) => ({ market_id: m._id.id, market_name: m._id.name, bids: m.bids, points: m.points })),
    numbers: numbers.map((n: any) => ({
      market_id: n._id.id, market_name: n._id.name, game_type: n._id.game, game_label: n._id.label,
      session: n._id.session, number: n._id.number, bids: n.bids, points: n.points,
    })),
  });
});

export default r;