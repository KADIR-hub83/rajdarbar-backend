/**
 * Bid game catalogue + validation + market timing (IST).
 * Backend is the source of truth: the mobile app only helps the user build bids,
 * every bid is re-validated here before any points are used.
 */

import { DAY_MIN, isHoliday, istMinutes, parseWindow, todaysResult, type MarketLike } from './marketDay.js';
export { parseWindow };

export type NumKind =
  | 'digit' | 'jodi' | 'sp' | 'dp' | 'tp' | 'panna'
  | 'oddeven' | 'sangam_a' | 'sangam_b' | 'sangam_full';

export interface GameDef {
  key: string;
  label: string;
  kind: NumKind;
  /** true = user must pick Open / Close session. false = no session (jodi / sangam style). */
  session: boolean;
}

export const GAME_LIST: GameDef[] = [
  { key: 'single_digit',        label: 'Single Digits',        kind: 'digit',       session: true },
  { key: 'single_digit_bulk',   label: 'Single Digits Bulk',   kind: 'digit',       session: true },
  { key: 'jodi',                label: 'Jodi',                 kind: 'jodi',        session: false },
  { key: 'jodi_bulk',           label: 'Jodi Bulk',            kind: 'jodi',        session: false },
  { key: 'single_pana',         label: 'Single Pana',          kind: 'sp',          session: true },
  { key: 'single_pana_bulk',    label: 'Single Pana Bulk',     kind: 'sp',          session: true },
  { key: 'double_pana',         label: 'Double Pana',          kind: 'dp',          session: true },
  { key: 'double_pana_bulk',    label: 'Double Pana Bulk',     kind: 'dp',          session: true },
  { key: 'triple_pana',         label: 'Triple Pana',          kind: 'tp',          session: true },
  { key: 'panel_group',         label: 'Panel Group',          kind: 'panna',       session: true },
  { key: 'sp_dp_tp',            label: 'SP DP TP',             kind: 'panna',       session: true },
  { key: 'choice_panna_sp_dp',  label: 'Choice Panna SP DP',   kind: 'panna',       session: true },
  { key: 'sp_motor',            label: 'SP Motor',             kind: 'sp',          session: true },
  { key: 'dp_motor',            label: 'DP Motor',             kind: 'dp',          session: true },
  { key: 'odd_even',            label: 'Odd Even',             kind: 'oddeven',     session: true },
  { key: 'two_digits_panel',    label: 'Two Digits Panel',     kind: 'panna',       session: true },
  { key: 'group_jodi',          label: 'Group Jodi',           kind: 'jodi',        session: false },
  { key: 'digit_based_jodi',    label: 'Digit Based Jodi',     kind: 'jodi',        session: false },
  { key: 'red_bracket',         label: 'Red Bracket',          kind: 'jodi',        session: false },
  { key: 'half_sangam_a',       label: 'Half Sangam A',        kind: 'sangam_a',    session: false },
  { key: 'half_sangam_b',       label: 'Half Sangam B',        kind: 'sangam_b',    session: false },
  { key: 'full_sangam',         label: 'Full Sangam',          kind: 'sangam_full', session: false },
];

export const GAMES: Record<string, GameDef> = Object.fromEntries(GAME_LIST.map((g) => [g.key, g]));
export const GAME_KEYS = GAME_LIST.map((g) => g.key) as [string, ...string[]];

/* ───────── number validation ───────── */

// Matka ordering: digits of a pana go in ascending order with 0 counted as 10 (so 190 is valid, 109 is not).
const rank = (d: string) => (d === '0' ? 10 : Number(d));

export function pannaClass(s: string): 'sp' | 'dp' | 'tp' | null {
  if (!/^\d{3}$/.test(s)) return null;
  const [a, b, c] = [rank(s[0]), rank(s[1]), rank(s[2])];
  if (!(a <= b && b <= c)) return null;
  if (a === b && b === c) return 'tp';
  if (a === b || b === c) return 'dp';
  return 'sp';
}

export function validNumber(kind: NumKind, n: string): boolean {
  switch (kind) {
    case 'digit': return /^\d$/.test(n);
    case 'jodi': return /^\d{2}$/.test(n);
    case 'sp': return pannaClass(n) === 'sp';
    case 'dp': return pannaClass(n) === 'dp';
    case 'tp': return pannaClass(n) === 'tp';
    case 'panna': return pannaClass(n) !== null;
    case 'oddeven': return n === 'odd' || n === 'even';
    case 'sangam_a': { const m = /^(\d{3})-(\d)$/.exec(n); return !!m && pannaClass(m[1]) !== null; }
    case 'sangam_b': { const m = /^(\d)-(\d{3})$/.exec(n); return !!m && pannaClass(m[2]) !== null; }
    case 'sangam_full': { const m = /^(\d{3})-(\d{3})$/.exec(n); return !!m && pannaClass(m[1]) !== null && pannaClass(m[2]) !== null; }
  }
}

/* ───────── market timing (IST) ───────── */

/**
 * A market is OPEN for bidding all day (from midnight IST) until TODAY's full result is out, unless it is a holiday.
 *  - open session bids stop once the open result is out (or, as a safety net, after the first half of the window)
 *  - close session bids stop when the full result is out
 */
export const OPEN_PHASE_FRACTION = 0.5;

export const fmtMin = (m: number) => {
  const x = ((m % DAY_MIN) + DAY_MIN) % DAY_MIN;
  const h = Math.floor(x / 60);
  return `${String(h % 12 || 12).padStart(2, '0')}:${String(x % 60).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};

export interface Timing {
  known: boolean;
  marketOpen: boolean;
  openPhase: boolean;
  holiday: boolean;
  /** "07:05 PM" – scheduled open result time */
  openLast: string | null;
  /** "08:05 PM" – scheduled close result time */
  closeLast: string | null;
  opensAt: string | null;
  reason: string | null;
}

export function marketTiming(m: MarketLike, nowMs = Date.now()): Timing {
  const w = parseWindow(m.time ?? '');
  const none = { openPhase: false, openLast: null, closeLast: null, opensAt: null };

  if (isHoliday(m, nowMs)) return { known: !!w, marketOpen: false, holiday: true, reason: 'Market is closed today (holiday)', ...none };
  if (!w) return { known: false, marketOpen: false, holiday: false, reason: 'Market timing is not available', ...none };

  const [start, end] = w;
  const len = end > start ? end - start : end + DAY_MIN - start;
  const openCut = Math.floor(len * OPEN_PHASE_FRACTION);
  const crossesMidnight = end <= start;
  const n = istMinutes(nowMs);

  const parts = (todaysResult(m, nowMs) || '').split('-').filter(Boolean);
  const fullOut = parts.length === 3;
  const openOut = parts.length >= 2;

  const marketOpen = !fullOut;
  const pastOpenCut = !crossesMidnight && n >= start + openCut;

  return {
    known: true,
    marketOpen,
    openPhase: marketOpen && !openOut && !pastOpenCut,
    holiday: false,
    openLast: fmtMin(start + openCut),
    closeLast: fmtMin(end),
    opensAt: fmtMin(start),
    reason: marketOpen ? null : 'Bidding is closed for today',
  };
}

export type SessionName = 'open' | 'close';

export interface GameAvailability { open: boolean; sessions: { open: boolean; close: boolean } }

export function availability(def: GameDef, t: Timing): GameAvailability {
  if (def.session) {
    const sessions = { open: t.marketOpen && t.openPhase, close: t.marketOpen };
    return { open: sessions.open || sessions.close, sessions };
  }
  const ok = t.marketOpen && t.openPhase;
  return { open: ok, sessions: { open: ok, close: ok } };
}