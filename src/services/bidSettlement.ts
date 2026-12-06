import { collection, withMongoTransaction } from '../db/mongo.js';
import { emitActivity } from '../lib/events.js';
import { GAMES } from './bidGames.js';
import { loadRates, payoutFor, rateForBid, type Rate } from './bidPayout.js';
import { applyPoints } from './points.js';

/**
 * Win / loss for market bids AND the points a win pays.
 *   Market result looks like  "123-45-678"  = open pana - jodi - close pana
 *   (before the close result is out it is "123-4": open pana + open digit only).
 *   open digit = jodi[0], close digit = jodi[1].
 *
 * Lost bid : status -> lost (the stake was already taken when the bid was placed).
 * Won bid  : status -> won  AND  floor(points x reward / stake) is credited to the wallet (ledger kind "game_win"),
 *            both in ONE database transaction. The bid is claimed with a conditional update first, so even if
 *            several servers settle at the same moment a bid can never be paid twice.
 */

// The market keeps only ONE current result, so a result only counts for a bid if it arrived after the bid
// and within this window (stops yesterday's / tomorrow's result from settling a bid).
const MAX_RESULT_DELAY_MS = 20 * 3600_000;

/** Won bids that were settled by the old code (status only, no points) are paid once, if settled within this many days. */
const BACKPAY_DAYS = 14;

type Parts = { open: string; close: string; openDigit: string; closeDigit: string; jodi: string; full: boolean };

function parseResult(result: string): Parts {
  const [o = '', j = '', c = ''] = (result || '').split('-');
  const open = /^\d{3}$/.test(o) ? o : '';
  const close = /^\d{3}$/.test(c) ? c : '';
  const jodi = /^\d{1,2}$/.test(j) ? j : '';
  return { open, close, jodi, openDigit: jodi[0] ?? '', closeDigit: jodi.length === 2 ? jodi[1] : '', full: !!open && !!close && jodi.length === 2 };
}

/** 'won' | 'lost' | null (result for this bid is not out yet) */
export function evaluateBid(gameType: string, session: string | null, number: string, p: Parts): 'won' | 'lost' | null {
  const def = GAMES[gameType];
  if (!def) return null;
  const res = (hit: boolean) => (hit ? 'won' : 'lost');

  switch (def.kind) {
    case 'digit':
    case 'oddeven': {
      const d = session === 'open' ? (p.open ? p.openDigit : '') : session === 'close' ? (p.full ? p.closeDigit : '') : '';
      if (!d) return null;
      return res(def.kind === 'digit' ? number === d : number === (Number(d) % 2 === 0 ? 'even' : 'odd'));
    }
    case 'sp': case 'dp': case 'tp': case 'panna': {
      const pana = session === 'open' ? p.open : session === 'close' ? (p.full ? p.close : '') : '';
      return pana ? res(number === pana) : null;
    }
    case 'jodi':
      return p.full ? res(number === p.jodi) : null;
    case 'sangam_a':
      return p.full ? res(number === `${p.open}-${p.closeDigit}`) : null;
    case 'sangam_b':
      return p.full ? res(number === `${p.openDigit}-${p.close}`) : null;
    case 'sangam_full':
      return p.full ? res(number === `${p.open}-${p.close}`) : null;
  }
}

const winReason = (b: any, back = false) =>
  `Win${back ? ' (credited late)' : ''} · ${b.marketName} · ${b.gameLabel}${b.session ? ` (${b.session})` : ''} · ${b.number}`;

/**
 * Marks one pending bid as won and pays it. Returns false when it was not (or could not be) settled.
 * Everything happens in one transaction: either status + wallet + ledger all change, or nothing does.
 */
async function settleWonBid(b: any, result: string, rate: Rate, now: Date): Promise<boolean> {
  const award = payoutFor(b.points, rate);
  return withMongoTransaction(async (s) => {
    const claimed = await collection('market_bids').findOneAndUpdate(
      { id: b.id, status: 'pending' },
      { $set: { status: 'won', result, settledAt: now, pointsAwarded: award, rateKey: rate.key, rateStake: rate.stake, rateReward: rate.reward, creditedAt: now } },
      { session: s, returnDocument: 'after' },
    );
    if (!claimed) return false; // somebody else settled it first
    if (award > 0) {
      await applyPoints(s, { userId: b.userId, kind: 'game_win', amount: award, reason: winReason(b), refType: 'market_bid', refId: b.id });
    }
    return true;
  });
}

export async function settlePendingBids(extra: Record<string, unknown> = {}): Promise<number> {
  const bids = collection('market_bids');
  const pending = await bids.find({ status: 'pending', ...extra }).limit(5000).toArray();
  if (!pending.length) return 0;

  const markets = await collection('markets')
    .find({ id: { $in: [...new Set(pending.map((b: any) => b.marketId))] } }, { projection: { id: 1, result: 1, resultUpdatedAt: 1 } })
    .toArray();
  const byId = new Map(markets.map((m: any) => [m.id, m]));
  const rates = await loadRates();

  const now = new Date();
  const lostOps: any[] = [];
  const won: { b: any; result: string; rate: Rate }[] = [];

  for (const b of pending as any[]) {
    const m: any = byId.get(b.marketId);
    if (!m?.result || !m.resultUpdatedAt) continue;
    const at = new Date(m.resultUpdatedAt).getTime();
    const placed = new Date(b.createdAt).getTime();
    if (at <= placed || at > placed + MAX_RESULT_DELAY_MS) continue;

    const status = evaluateBid(b.gameType, b.session, b.number, parseResult(m.result));
    if (!status) continue;

    if (status === 'lost') {
      lostOps.push({ updateOne: { filter: { id: b.id, status: 'pending' }, update: { $set: { status: 'lost', result: m.result, settledAt: now, pointsAwarded: 0 } } } });
      continue;
    }
    const rate = rateForBid(b, rates);
    if (!rate) { console.error(`[bids] bid ${b.id} won but no chart rate exists for "${b.gameType}" — left pending, add a rate in Chart Rate Management`); continue; }
    won.push({ b, result: m.result, rate });
  }

  let settled = 0;
  if (lostOps.length) { await bids.bulkWrite(lostOps, { ordered: false }); settled += lostOps.length; }
  for (const w of won) {
    try { if (await settleWonBid(w.b, w.result, w.rate, now)) settled++; }
    catch (e) { console.error(`[bids] paying bid ${w.b.id} failed (will retry)`, e); }
  }

  if (settled) emitActivity('predictions');
  return settled;
}

/**
 * One-time back-pay: bids the OLD code marked "won" without paying (they have no creditedAt).
 * Each one is paid exactly once; creditedAt is the guard.
 */
export async function creditUnpaidWonBids(): Promise<number> {
  const bids = collection('market_bids');
  const since = new Date(Date.now() - BACKPAY_DAYS * 86_400_000);
  const unpaid = await bids.find({ status: 'won', creditedAt: { $exists: false }, settledAt: { $gte: since } }).limit(500).toArray();
  if (!unpaid.length) return 0;

  const rates = await loadRates();
  let paid = 0;
  for (const b of unpaid as any[]) {
    const rate = rateForBid(b, rates);
    if (!rate) continue;
    const award = payoutFor(b.points, rate);
    try {
      const ok = await withMongoTransaction(async (s) => {
        const claimed = await bids.findOneAndUpdate(
          { id: b.id, status: 'won', creditedAt: { $exists: false } },
          { $set: { pointsAwarded: award, rateKey: rate.key, rateStake: rate.stake, rateReward: rate.reward, creditedAt: new Date() } },
          { session: s, returnDocument: 'after' },
        );
        if (!claimed) return false;
        if (award > 0) await applyPoints(s, { userId: b.userId, kind: 'game_win', amount: award, reason: winReason(b, true), refType: 'market_bid', refId: b.id });
        return true;
      });
      if (ok) paid++;
    } catch (e) { console.error(`[bids] back-pay of bid ${b.id} failed (will retry)`, e); }
  }
  if (paid) { console.log(`[bids] credited ${paid} previously unpaid winning bid(s)`); emitActivity('predictions'); }
  return paid;
}

let last = 0;
let running = false;
/** Cheap to call on every list request: runs at most once every 15 seconds, never twice at the same time. */
export async function settleThrottled(): Promise<void> {
  if (running || Date.now() - last < 15_000) return;
  last = Date.now(); running = true;
  try { await settlePendingBids(); await creditUnpaidWonBids(); }
  catch (e) { console.error('bid settlement failed', e); }
  finally { running = false; }
}

export function startBidSettler(): void {
  void settleThrottled(); // pay anything that is waiting right after a restart
  const t = setInterval(() => { last = 0; void settleThrottled(); }, 60_000);
  t.unref();
}