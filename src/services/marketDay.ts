/**
 * "Which day is this result from?" helpers (all IST).
 *
 * The source keeps showing the LAST result until the new one is out, so a market that shows a number
 * is not necessarily showing TODAY's number. A result only counts as today's when it was updated on the
 * same business day as "now". Markets whose window crosses midnight (11 PM - 1 AM) belong to the day
 * they start, so for them the business day rolls over at the window's end time instead of midnight.
 */

export const IST_OFFSET_MS = 330 * 60_000;
export const DAY_MIN = 1440;

export interface MarketLike {
  time?: string | null;
  result?: string | null;
  resultUpdatedAt?: Date | string | null;
  holiday?: boolean | null;
  /** weekly off days, 0 = Sunday ... 6 = Saturday */
  offDays?: number[] | null;
}

/** "10:00 AM - 11:30 AM" -> [600, 690] minutes since midnight. null when it can't be read. */
export function parseWindow(time: string): [number, number] | null {
  const m = /(\d{1,2}):(\d{2})\s?(AM|PM)\s*(?:-|–|to)\s*(\d{1,2}):(\d{2})\s?(AM|PM)/i.exec(time || '');
  if (!m) return null;
  const toMin = (h: string, mi: string, ap: string) => ((Number(h) % 12) + (ap.toUpperCase() === 'PM' ? 12 : 0)) * 60 + Number(mi);
  const a = toMin(m[1], m[2], m[3]);
  const b = toMin(m[4], m[5], m[6]);
  return a === b ? null : [a, b];
}

export const istDay = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
export const istMinutes = (ms: number) => { const d = new Date(ms + IST_OFFSET_MS); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

const shiftMs = (time?: string | null) => {
  const w = parseWindow(time ?? '');
  return w && w[1] <= w[0] ? w[1] * 60_000 : 0;
};
export const businessDay = (ms: number, time?: string | null) => istDay(ms - shiftMs(time));

export function isHoliday(m: MarketLike, nowMs = Date.now()): boolean {
  if (m.holiday) return true;
  const off = m.offDays;
  if (!Array.isArray(off) || !off.length) return false;
  return off.includes(new Date(nowMs - shiftMs(m.time) + IST_OFFSET_MS).getUTCDay());
}

/** Today's result, or '' when today's number is not out yet (even if the source still shows yesterday's). */
export function todaysResult(m: MarketLike, nowMs = Date.now()): string {
  if (!m.result || !m.resultUpdatedAt) return '';
  const at = new Date(m.resultUpdatedAt).getTime();
  return businessDay(at, m.time) === businessDay(nowMs, m.time) ? m.result : '';
}