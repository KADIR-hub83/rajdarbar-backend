import * as cheerio from 'cheerio';

/** Pure helpers (no DB / env imports) so they are easy to test. */

export type ScrapedMarket = {
  name: string; time: string; result: string;
  /** true when the source showed a result whose digits don't add up (typo on that site) — it was dropped. */
  invalid?: boolean;
};

const RESULT_RE =
  /([A-Za-z][A-Za-z .&'-]{1,38}?)\s+((?:[\d*]{3}\s*-\s*[\d*]{1,2}\s*-\s*[\d*]{3})|(?:[\d*]{3}\s*-\s*[\d*]{1,2})|loading)(?![\d*]|-[\d*])/i;
const TIME_RE = /(\d{1,2}:\d{2}\s?(?:AM|PM))\s*(?:-|–|to)?\s*(\d{1,2}:\d{2}\s?(?:AM|PM))/i;
const TIME_RE_G = new RegExp(TIME_RE.source, 'gi');
const NOT_A_NAME = /^(open|close|result|results|chart|jodi|panel|panna|time|loading|live|am|pm|today|yesterday)$/i;
// Words that appear in sentences/FAQs but never in a market name.
const STOP_WORDS = new Set(['what', 'when', 'how', 'why', 'which', 'who', 'does', 'do', 'is', 'are', 'the', 'a', 'an', 'of', 'in', 'on', 'for', 'with', 'to', 'number', 'numbers', 'complete', 'like', 'example', 'online', 'free', 'tips', 'guessing', 'play', 'game', 'chart', 'charts']);

/** "KALYAN NIGHT", "Kalyan Night", "RAJA-RANI MORNING" ✓ — "What", "does a complete number like" ✗ */
function looksLikeMarketName(name: string): boolean {
  const words = name.split(' ');
  if (words.length > 5) return false;
  return words.every((w) => /^[A-Z][A-Za-z&'.-]*$/.test(w) && !STOP_WORDS.has(w.toLowerCase()));
}

const digitSum = (s: string) => [...s].reduce((a, d) => a + Number(d), 0) % 10;

/** Matka rule: last digit of the open panna's digit-sum = 1st jodi digit; same for close panna and 2nd jodi digit. */
export function isConsistentResult(result: string): boolean {
  if (!result) return true;
  const [o = '', j = '', c = ''] = result.split('-');
  if (!/^\d{3}$/.test(o) || !/^\d{1,2}$/.test(j)) return false;
  if (digitSum(o) !== Number(j[0])) return false;
  if (c) {
    if (!/^\d{3}$/.test(c) || j.length !== 2) return false;
    if (digitSum(c) !== Number(j[1])) return false;
  }
  return true;
}

export const marketKey = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** "***-**-***" → '' (pending), "123-6-***" → "123-6", "123-45-678" → same. */
function cleanResult(raw: string): string {
  if (/^loading$/i.test(raw)) return '';
  const parts = raw.replace(/\s+/g, '').split('-');
  while (parts.length && /^\*+$/.test(parts[parts.length - 1])) parts.pop();
  if (parts.some((p) => p.includes('*'))) return '';
  return parts.join('-');
}

export function parseMarkets(html: string): ScrapedMarket[] {
  // Put a space after every tag so text of neighbouring elements never glues together ("Kalyan123-45-678").
  const $ = cheerio.load(html.replace(/>(?=\S)/g, '> '));
  $('script,style,noscript').remove();
  const out = new Map<string, ScrapedMarket>();

  $('body *').each((_, el) => {
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (!text || text.length > 160) return;          // skip big containers; the small element holding one market will match

    const tm = TIME_RE.exec(text);
    const noTime = text.replace(TIME_RE_G, ' ').replace(/\s+/g, ' ').trim();
    const m = RESULT_RE.exec(noTime);
    if (!m) return;

    const name = m[1].replace(/\s+/g, ' ').trim();
    if (name.length < 3 || name.length > 40 || NOT_A_NAME.test(name) || !looksLikeMarketName(name)) return;

    const raw = cleanResult(m[2]);
    const ok = isConsistentResult(raw);
    const item: ScrapedMarket = {
      name,
      // "10:35 AM - 10:35 AM" (same start and end) is a site glitch, not a real time window
      time: tm && tm[1].toUpperCase() !== tm[2].toUpperCase() ? `${tm[1].toUpperCase()} - ${tm[2].toUpperCase()}` : '',
      result: ok ? raw : '',
      ...(ok ? {} : { invalid: true }),
    };
    const key = marketKey(name);
    const prev = out.get(key);
    if (!prev) out.set(key, item);
    else {
      if (!prev.time && item.time) prev.time = item.time;
      if (!prev.result && item.result) { prev.result = item.result; delete prev.invalid; }
    }
  });

  return [...out.values()];
}

/** open panna + jodi + close panna → "123-45-678" (shows only what is declared so far). */
export function buildResult(openPanna?: string, jodi?: string, closePanna?: string): string {
  if (!openPanna) return '';
  return [openPanna, jodi, closePanna].filter(Boolean).join('-');
}

/** "123-45-678" → parts. */
export function splitResult(result: string) {
  const [openPanna = '', jodi = '', closePanna = ''] = result ? result.split('-') : [];
  return { openPanna, jodi, closePanna };
}