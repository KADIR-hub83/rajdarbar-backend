import { collection } from '../db/mongo.js';
import { GAMES, pannaClass, type NumKind } from './bidGames.js';

/**
 * How many points a winning bid pays, taken from the admin's Chart Rate Management.
 *
 *   payout = floor(points x reward / stake)
 *   e.g. SINGLE OPEN  stake 10 -> reward 65 :  10 pts -> 65 pts,  20 pts -> 130 pts
 *
 * LOCK_RATE_AT_PLACEMENT = true  -> a bid is paid at the rate that was live when it was placed
 *                                   (what the user saw on screen). Changing the chart later only affects NEW bids.
 * LOCK_RATE_AT_PLACEMENT = false -> every unsettled bid is paid at the rate that is live when the result comes.
 */
export const LOCK_RATE_AT_PLACEMENT = true;

export interface Rate { key: string; stake: number; reward: number }

/** Odd / Even has no row in the default chart. Add a chart category with key "odd_even" to change this. */
const ODD_EVEN_FALLBACK: Rate = { key: 'odd_even', stake: 10, reward: 20 };

export async function loadRates(): Promise<Map<string, Rate>> {
  const docs = await collection('chart_rates').find({}, { projection: { _id: 0, key: 1, stake: 1, reward: 1 } }).toArray();
  return new Map(docs.map((d: any) => [d.key, { key: d.key, stake: d.stake, reward: d.reward }]));
}

/** Chart-rate keys to try, best match first. A category named exactly like the game key always wins. */
function defaultKeys(kind: NumKind, session: string | null, number: string): string[] {
  switch (kind) {
    case 'digit': return [session === 'open' ? 'single_open' : 'single_close'];
    case 'jodi': return ['jodi'];
    case 'sp': return ['single_panna'];
    case 'dp': return ['double_panna'];
    case 'tp': return ['triple_panna'];
    case 'panna': { // Panel Group / SP DP TP / Choice Panna: paid by the kind of pana that was picked
      const c = pannaClass(number);
      return [c === 'tp' ? 'triple_panna' : c === 'dp' ? 'double_panna' : 'single_panna'];
    }
    case 'sangam_a':
    case 'sangam_b': return ['half_sangam'];
    case 'sangam_full': return ['full_sangam'];
    case 'oddeven': return ['odd_even'];
  }
}

export function resolveRate(rates: Map<string, Rate>, gameType: string, session: string | null, number: string): Rate | null {
  const def = GAMES[gameType];
  if (!def) return null;
  for (const k of [gameType, ...defaultKeys(def.kind, session, number)]) {
    const r = rates.get(k);
    if (r && r.stake > 0 && r.reward > 0) return r;
  }
  return def.kind === 'oddeven' ? ODD_EVEN_FALLBACK : null;
}

export const payoutFor = (points: number, rate: Pick<Rate, 'stake' | 'reward'>) =>
  Math.max(0, Math.floor((points * rate.reward) / rate.stake));

/** The rate a stored bid must be paid at (placement snapshot, or the live rate for older bids). */
export function rateForBid(b: any, rates: Map<string, Rate>): Rate | null {
  if (LOCK_RATE_AT_PLACEMENT && b.rateStake > 0 && b.rateReward > 0) {
    return { key: b.rateKey ?? '', stake: b.rateStake, reward: b.rateReward };
  }
  return resolveRate(rates, b.gameType, b.session ?? null, b.number);
}