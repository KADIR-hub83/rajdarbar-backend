// import { Router } from 'express';
// import { z } from 'zod';
// import { collection } from '../db/mongo.js';
// import { idParam, offsetOf, paged, pageQ } from '../lib/http.js';
// import { GAME_KEYS, GAME_LIST } from '../services/bidGames.js';
// import { bidView, getMarketForBidding, MAX_BIDS_PER_BATCH, MAX_BID_POINTS, marketStatusPayload, MIN_BID_POINTS, placeBids } from '../services/bids.js';

// const r = Router();

// /** Game catalogue for the app (22 bid types). */
// r.get('/games', (_req, res) => {
//   res.json({ items: GAME_LIST, limits: { minPoints: MIN_BID_POINTS, maxPoints: MAX_BID_POINTS, maxBids: MAX_BIDS_PER_BATCH } });
// });

// /** Live timing + which games / sessions accept bids right now. */
// r.get('/markets/:id/status', async (req, res) => {
//   const market = await getMarketForBidding(idParam(req));
//   const account = await collection('virtual_points_accounts').findOne({ userId: req.user!.id }, { projection: { balance: 1 } });
//   res.json({ ...marketStatusPayload(market), balance: account?.balance ?? 0 });
// });

// /** Submit a list of bids for one market. */
// r.post('/markets/:id', async (req, res) => {
//   const b = z.object({
//     bids: z.array(z.object({
//       gameType: z.enum(GAME_KEYS),
//       session: z.enum(['open', 'close']).nullish(),
//       number: z.string().trim().min(1).max(12),
//       points: z.number().int(),
//     })).min(1).max(MAX_BIDS_PER_BATCH),
//   }).parse(req.body);

//   const out = await placeBids(req.user!.id, idParam(req), b.bids);
//   res.status(201).json(out);
// });

// /** My bid history. */
// r.get('/', async (req, res) => {
//   const p = pageQ.extend({
//     marketId: z.coerce.number().int().positive().optional(),
//     status: z.enum(['pending', 'won', 'lost']).optional(),
//   }).parse(req.query);

//   const filter: any = { userId: req.user!.id };
//   if (p.marketId) filter.marketId = p.marketId;
//   if (p.status) filter.status = p.status;
//   const [total, items] = await Promise.all([
//     collection('market_bids').countDocuments(filter),
//     collection('market_bids').find(filter).sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray(),
//   ]);
//   res.json(paged(items.map(bidView), total, p));
// });

// export default r;




import { Router } from 'express';
import { z } from 'zod';
import { collection } from '../db/mongo.js';
import { idParam, offsetOf, paged, pageQ } from '../lib/http.js';
import { GAME_KEYS, GAME_LIST } from '../services/bidGames.js';
import {
  bidView,
  getMarketForBidding,
  MAX_BIDS_PER_BATCH,
  MAX_BID_POINTS,
  marketStatusPayload,
  MIN_BID_POINTS,
  placeBids,
} from '../services/bids.js';
import { emitActivity } from '../lib/events.js';

const r = Router();

const dateQ = z.string().datetime({ offset: true }).optional();

/** Game catalogue for the app (22 bid types). */
r.get('/games', (_req, res) => {
  res.json({
    items: GAME_LIST,
    limits: {
      minPoints: MIN_BID_POINTS,
      maxPoints: MAX_BID_POINTS,
      maxBids: MAX_BIDS_PER_BATCH,
    },
  });
});

/** Live timing + which games / sessions accept bids right now. */
r.get('/markets/:id/status', async (req, res) => {
  const market = await getMarketForBidding(idParam(req));
  const account = await collection('virtual_points_accounts').findOne(
    { userId: req.user!.id },
    { projection: { balance: 1 } },
  );

  res.json({
    ...marketStatusPayload(market),
    balance: account?.balance ?? 0,
  });
});

/** Submit a list of bids for one market. */
r.post('/markets/:id', async (req, res) => {
  const b = z.object({
    bids: z.array(z.object({
      gameType: z.enum(GAME_KEYS),
      session: z.enum(['open', 'close']).nullish(),
      number: z.string().trim().min(1).max(12),
      points: z.number().int(),
    })).min(1).max(MAX_BIDS_PER_BATCH),
  }).parse(req.body);

  const out = await placeBids(req.user!.id, idParam(req), b.bids);
  res.status(201).json(out);
});

/**
 * My bid history.
 * Date range is inclusive of from and exclusive of to.
 * All queries are scoped to the authenticated user.
 */

/**
 * My bid history.
 * Date range is inclusive of from and exclusive of to.
 * All queries are scoped to the authenticated user.
 * Current market results are attached for pending bids.
 */
r.get('/', async (req, res) => {
  const p = pageQ.extend({
    marketId: z.coerce.number().int().positive().optional(),
    status: z.enum(['pending', 'won', 'lost']).optional(),
    from: dateQ,
    to: dateQ,
  }).parse(req.query);

  if (p.from && p.to && new Date(p.from) >= new Date(p.to)) {
    return res.status(400).json({
      error: {
        code: 'INVALID_DATE_RANGE',
        message: 'from must be earlier than to',
      },
    });
  }

  const filter: Record<string, any> = {
    userId: req.user!.id,
  };

  if (p.marketId) filter.marketId = p.marketId;
  if (p.status) filter.status = p.status;

  if (p.from || p.to) {
    filter.createdAt = {};
    if (p.from) filter.createdAt.$gte = new Date(p.from);
    if (p.to) filter.createdAt.$lt = new Date(p.to);
  }

  const [total, items] = await Promise.all([
    collection('market_bids').countDocuments(filter),
    collection('market_bids')
      .find(filter)
      .sort({ id: -1 })
      .skip(offsetOf(p))
      .limit(p.pageSize)
      .toArray(),
  ]);

  // Fetch current market results for only the markets in this page.
  const marketIds = [
    ...new Set(items.map((bid: any) => bid.marketId)),
  ];

  const markets = marketIds.length
    ? await collection('markets')
        .find(
          { id: { $in: marketIds } },
          {
            projection: {
              id: 1,
              openPanna: 1,
              jodi: 1,
              closePanna: 1,
              result: 1,
              resultUpdatedAt: 1,
            },
          },
        )
        .toArray()
    : [];

  const marketMap = new Map(
    markets.map((market: any) => [market.id, market]),
  );

  const enrichedItems = items.map((bid: any) => {
    const view = bidView(bid);
    const market: any = marketMap.get(bid.marketId);

    if (!market) {
      return {
        ...view,
        openResult: '',
        marketResult: '',
        marketJodi: '',
        closeResult: '',
        marketResultAt: null,
      };
    }

    const marketResult = String(market.result ?? '').trim();

    const resultParts = marketResult.split('-');
    const resultOpenPanna = resultParts[0] ?? '';

    const openPanna =
      String(market.openPanna ?? '').trim() || resultOpenPanna;
      const resultOpenDigit =
  resultParts[1]?.length === 1 &&
  /^\d$/.test(resultParts[1])
    ? resultParts[1]
    : String(market.jodi ?? '').trim().charAt(0);

const openResult = openPanna
  ? `${openPanna}-${resultOpenDigit || '*'}-***`
  : '';

    return {
      ...view,
      openResult: openResult,
      marketResult,
      marketJodi: String(market.jodi ?? '').trim(),
      closeResult: String(market.closePanna ?? '').trim(),
      marketResultAt: market.resultUpdatedAt ?? null,
    };
  });

  return res.json(paged(enrichedItems, total, p));
});


/**
 * Permanently delete ONLY the authenticated user's pending bid.
 * Settled bids are protected to preserve settlement/audit history.
 */
r.delete('/:id', async (req, res) => {
  const bidId = idParam(req);

  const result = await collection('market_bids').deleteOne({
    id: bidId,
    userId: req.user!.id,
    status: 'pending',
  });

  if (result.deletedCount !== 1) {
    const exists = await collection('market_bids').findOne(
      { id: bidId, userId: req.user!.id },
      { projection: { id: 1, status: 1 } },
    );

    if (!exists) {
      return res.status(404).json({
        error: {
          code: 'BID_NOT_FOUND',
          message: 'Bid not found for this user',
        },
      });
    }

    return res.status(409).json({
      error: {
        code: 'BID_ALREADY_SETTLED',
        message: 'Settled Win/Loss bids cannot be permanently deleted',
      },
    });
  }

  emitActivity('predictions');

  return res.json({
    ok: true,
    deletedId: bidId,
  });
});

export default r;
