import { collection } from '../db/mongo.js';
import { emitActivity } from '../lib/events.js';
import { GAMES } from './bidGames.js';

/**
 * Win / loss for market bids.
 *   Market result looks like  "123-45-678"  = open pana - jodi - close pana
 *   (before the close result is out it is "123-4": open pana + open digit only).
 *   open digit = jodi[0], close digit = jodi[1].
 * A bid is "won" when its number matches the part of the result it was placed on, otherwise "lost".
 * Only the status is stored – no points are credited here.
 */

// The market keeps only ONE current result, so a result only counts for a bid if it arrived after the bid
// and within this window (stops yesterday's / tomorrow's result from settling a bid).
const MAX_RESULT_DELAY_MS = 20 * 3600_000;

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

export async function settlePendingBids(extra: Record<string, unknown> = {}): Promise<number> {
  const bids = collection('market_bids');
  const pending = await bids.find({ status: 'pending', ...extra }).limit(5000).toArray();
  if (!pending.length) return 0;

  const markets = await collection('markets')
    .find({ id: { $in: [...new Set(pending.map((b: any) => b.marketId))] } }, { projection: { id: 1, result: 1, resultUpdatedAt: 1 } })
    .toArray();
  const byId = new Map(markets.map((m: any) => [m.id, m]));

  const now = new Date();
  const ops: any[] = [];
  for (const b of pending as any[]) {
    const m: any = byId.get(b.marketId);
    if (!m?.result || !m.resultUpdatedAt) continue;
    const at = new Date(m.resultUpdatedAt).getTime();
    const placed = new Date(b.createdAt).getTime();
    if (at <= placed || at > placed + MAX_RESULT_DELAY_MS) continue;

    const status = evaluateBid(b.gameType, b.session, b.number, parseResult(m.result));
    if (!status) continue;
    ops.push({ updateOne: { filter: { id: b.id, status: 'pending' }, update: { $set: { status, result: m.result, settledAt: now } } } });
  }

  if (ops.length) {
    await bids.bulkWrite(ops, { ordered: false });
    emitActivity('predictions');
  }
  return ops.length;
}

let last = 0;
/** Cheap to call on every list request: runs at most once every 15 seconds. */
export async function settleThrottled(): Promise<void> {
  if (Date.now() - last < 15_000) return;
  last = Date.now();
  try { await settlePendingBids(); } catch (e) { console.error('bid settlement failed', e); }
}

export function startBidSettler(): void {
  const t = setInterval(() => { last = 0; void settleThrottled(); }, 60_000);
  t.unref();
}