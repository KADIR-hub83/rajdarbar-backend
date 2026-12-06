import { collection, nextId, withMongoTransaction } from '../db/mongo.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { emitActivity } from '../lib/events.js';
import { applyPoints } from './points.js';
import { GAMES, availability, marketTiming, validNumber, type SessionName } from './bidGames.js';
import { loadRates, resolveRate } from './bidPayout.js';

export const MIN_BID_POINTS = 1;
export const MAX_BID_POINTS = 100_000;
export const MAX_BIDS_PER_BATCH = 300;

export interface BidInput {
  gameType: string;
  session?: SessionName | null;
  number: string;
  points: number;
}

const rateFields = (r: { key: string; stake: number; reward: number } | null) =>
  r ? { rateKey: r.key, rateStake: r.stake, rateReward: r.reward } : {};

export const batchCode = (id: number) => `BID-${String(id).padStart(8, '0')}`;

export async function getMarketForBidding(marketId: number) {
  const market: any = await collection('markets').findOne({ id: marketId, visible: true });
  if (!market) throw notFound('Market not found');
  return market;
}

export function marketStatusPayload(market: any) {
  const timing = marketTiming(market);
  return {
    market: { id: market.id, name: market.displayName || market.name, time: market.time ?? '' },
    timing,
    games: Object.fromEntries(
      Object.values(GAMES).map((g) => [g.key, availability(g, timing)]),
    ),
  };
}

/** Validates every bid, takes the total from the wallet in ONE ledger entry and stores one row per number. */
export async function placeBids(userId: number, marketId: number, input: BidInput[]) {
  const market = await getMarketForBidding(marketId);
  const timing = marketTiming(market);
  if (!timing.marketOpen) throw conflict(timing.reason ?? 'Bidding is closed for this market', 'MARKET_CLOSED');

  const marketName: string = market.displayName || market.name;
  let total = 0;

  const rows = input.map((b, i) => {
    const def = GAMES[b.gameType];
    if (!def) throw badRequest(`Bid ${i + 1}: unknown game`, 'INVALID_GAME');

    const session = def.session ? b.session ?? null : null;
    if (def.session && session !== 'open' && session !== 'close') throw badRequest(`${def.label}: choose Open or Close`, 'INVALID_SESSION');
    if (!def.session && b.session) throw badRequest(`${def.label} has no session`, 'INVALID_SESSION');

    const number = b.number.trim().toLowerCase();
    if (!validNumber(def.kind, number)) throw badRequest(`${def.label}: "${b.number}" is not a valid number`, 'INVALID_NUMBER');

    if (!Number.isInteger(b.points) || b.points < MIN_BID_POINTS || b.points > MAX_BID_POINTS) {
      throw badRequest(`Points per bid must be between ${MIN_BID_POINTS} and ${MAX_BID_POINTS}`, 'INVALID_POINTS');
    }

    const a = availability(def, timing);
    const ok = def.session ? a.sessions[session as SessionName] : a.open;
    if (!ok) throw conflict(`${def.label}${session ? ` (${session})` : ''} bidding is closed now`, 'GAME_CLOSED');

    total += b.points;
    return { def, session, number, points: b.points };
  });

  // Chart rates are read once and saved on every bid, so a bid is paid at the rate the user saw when betting.
  const rates = await loadRates();
  const batchId = await nextId('market_bid_batches');

  const result = await withMongoTransaction(async (s) => {
    const ledger = await applyPoints(s, {
      userId,
      kind: 'game_stake',
      amount: -total,
      reason: `Bids · ${marketName} · ${rows.length} number(s)`,
      refType: 'market_bid_batch',
      refId: batchId,
    });

    const now = new Date();
    const docs: any[] = [];
    for (const r of rows) {
      docs.push({
        id: await nextId('market_bids'),
        batchId,
        userId,
        marketId: market.id,
        marketName,
        gameType: r.def.key,
        gameLabel: r.def.label,
        session: r.session,
        number: r.number,
        points: r.points,
        status: 'pending',
        pointsAwarded: 0,
        ...rateFields(resolveRate(rates, r.def.key, r.session, r.number)),
        createdAt: now,
      });
    }
    await collection('market_bids').insertMany(docs, { session: s });
    return { balance: ledger.balanceAfter, docs };
  });

  emitActivity('predictions');

  return {
    batch_code: batchCode(batchId),
    count: result.docs.length,
    total_points: total,
    balance: result.balance,
  };
}

export const bidView = (b: any) => ({
  id: b.id,
  batch_code: batchCode(b.batchId),
  market_id: b.marketId,
  market_name: b.marketName,
  game_type: b.gameType,
  game_label: b.gameLabel,
  session: b.session,
  number: b.number,
  points: b.points,
  status: b.status,
  result: b.result ?? null,
  /** Points added to the wallet for this bid (0 while pending / when lost). */
  points_awarded: b.status === 'won' ? (b.pointsAwarded ?? 0) : 0,
  rate: b.rateStake && b.rateReward ? { stake: b.rateStake, reward: b.rateReward } : null,
  settled_at: b.settledAt ?? null,
  created_at: b.createdAt,
});