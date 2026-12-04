import { env } from '../config/env.js';
import { invalidate } from '../lib/cache.js';
import { collection, isMongoDuplicateKey, nextId } from '../db/mongo.js';
import { emitActivity } from '../lib/events.js';
import { marketKey, parseMarkets, splitResult, type ScrapedMarket } from './market-parser.js';
import { istDay } from './marketDay.js';

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

type SourceReport = { host: string; ok: boolean; count: number; error?: string };
export type ScrapeSummary = {
  status: 'success' | 'failed';
  trigger: 'auto' | 'manual';
  found: number; created: number; updated: number;
  sources: SourceReport[];
  at: Date;
};

const safeError = (e: any) =>
  String(e?.message ?? 'Fetch failed').replace(/https?:\/\/\S+/gi, '[URL]').slice(0, 200);

export const configuredSources = () =>
  env.MARKETS_SOURCES.split(',').map((s) => s.trim()).filter((u) => /^https:\/\//i.test(u));

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const reader = res.body?.getReader();
  if (!reader) throw new Error('Empty response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_HTML_BYTES) { await reader.cancel(); throw new Error('Response too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function ensureMarketIndexes() {
  await collection('markets').createIndex({ key: 1 }, { unique: true });
  await collection('markets').createIndex({ visible: 1, sortOrder: 1, name: 1 });
  await collection('market_scrape_logs').createIndex({ createdAt: -1 });
}

async function doScrape(trigger: 'auto' | 'manual'): Promise<ScrapeSummary> {
  const reports: SourceReport[] = [];
  const merged = new Map<string, ScrapedMarket>();

  for (const url of configuredSources()) {
    const host = new URL(url).hostname;
    try {
      const list = parseMarkets(await fetchHtml(url));
      reports.push({ host, ok: true, count: list.length });
      if (!list.length) console.warn(`[markets] source ${host} returned 0 markets`);
      for (const m of list) {
        const key = marketKey(m.name);
        const prev = merged.get(key);
        if (!prev) merged.set(key, { ...m });                 // first source wins…
        else {                                                // …later sources only fill blanks
          if (!prev.time && m.time) prev.time = m.time;
          if (!prev.result && m.result) { prev.result = m.result; delete prev.invalid; }
          else if (!prev.result && !m.invalid) delete prev.invalid;   // another source says "pending" → not a bad result
        }
      }
    } catch (e) {
      reports.push({ host, ok: false, count: 0, error: safeError(e) });
      console.warn(`[markets] source ${host} failed: ${safeError(e)}`);
    }
  }

  const markets = collection('markets');
  const now = new Date();
  let created = 0, updated = 0;

  // If every source failed we leave existing data untouched (never wipe on a bad run).
  for (const m of merged.values()) {
    const key = marketKey(m.name);
    const existing = await markets.findOne({ key });

    if (!existing) {
      try {
        await markets.insertOne({
          id: await nextId('markets'), key, name: m.name, displayName: null,
          time: m.time, result: m.result, ...splitResult(m.result),
          source: 'scraped', resultMode: 'auto',
          visible: env.MARKETS_DEFAULT_VISIBLE === 'true',    // new markets stay hidden until an admin enables them
          sortOrder: 0, lastSeenAt: now, resultUpdatedAt: m.result ? now : null,
          createdAt: now, updatedAt: now,
        });
        created++;
      } catch (e) { if (!isMongoDuplicateKey(e)) throw e; }
      continue;
    }

    if (existing.source !== 'scraped') continue;              // custom markets are never touched by the scraper

    const set: Record<string, any> = { lastSeenAt: now };
    if (m.time && m.time !== existing.time) set.time = m.time;
    if (existing.resultMode !== 'manual' && !m.invalid && m.result !== existing.result) {   // a typo'd result never overwrites a good one
      // keep the last finished result, so the app can still say "Yesterday · 3 Dec" after the source resets to ***
      if (existing.result?.split('-').length === 3 && existing.resultUpdatedAt
        && istDay(new Date(existing.resultUpdatedAt).getTime()) !== istDay(new Date(now as any).getTime())) {
        Object.assign(set, { prevResult: existing.result, prevResultAt: existing.resultUpdatedAt });
      }

      Object.assign(set, { result: m.result, ...splitResult(m.result), resultUpdatedAt: now });
    }
    if (Object.keys(set).length > 1) { set.updatedAt = now; updated++; }
    await markets.updateOne({ id: existing.id }, { $set: set });
  }

  const status: 'success' | 'failed' = merged.size ? 'success' : 'failed';
  const summary: ScrapeSummary = { status, trigger, found: merged.size, created, updated, sources: reports, at: now };

  await collection('market_scrape_logs').insertOne({ id: await nextId('market_scrape_logs'), ...summary, createdAt: now });
  await collection('market_scrape_logs').deleteMany({ createdAt: { $lt: new Date(Date.now() - 7 * 86_400_000) } });

  if (created || updated) {
    await invalidate('markets:public:snapshot:v1');
    emitActivity('markets');
  }
  if (status === 'failed') console.error('[markets] scrape failed:', reports.map((r) => `${r.host}: ${r.error ?? '0 markets'}`).join(' | '));
  else console.log(`[markets] scrape ok: ${merged.size} found, ${created} new, ${updated} updated`);
  return summary;
}

let running: Promise<ScrapeSummary> | null = null;
/** Only one scrape runs at a time; concurrent callers share the same run. */
export function scrapeNow(trigger: 'auto' | 'manual' = 'manual') {
  if (!running) running = doScrape(trigger).finally(() => { running = null; });
  return running;
}

export async function getScrapeStatus() {
  const last = await collection('market_scrape_logs').find({}).sort({ createdAt: -1 }).limit(1).next();
  return {
    enabled: env.MARKETS_SCRAPER_ENABLED === 'true',
    intervalSeconds: env.MARKETS_SCRAPE_INTERVAL_SECONDS,
    defaultVisible: env.MARKETS_DEFAULT_VISIBLE === 'true',
    sources: configuredSources().map((u) => new URL(u).hostname),
    last: last ? { status: last.status, trigger: last.trigger, found: last.found, created: last.created, updated: last.updated, sources: last.sources, at: last.createdAt } : null,
  };
}

let timer: NodeJS.Timeout | undefined;
let initialTimer: NodeJS.Timeout | undefined;

export async function startMarketScraper() {
  await ensureMarketIndexes();

  if (env.MARKETS_SCRAPER_ENABLED !== 'true') {
    console.log('[markets] auto-fetch disabled (MARKETS_SCRAPER_ENABLED=false)');
    return;
  }

  const run = () =>
    void scrapeNow('auto').catch((e) =>
      console.error('[markets] scrape error:', safeError(e)),
    );

  initialTimer = setTimeout(run, 5_000);
  timer = setInterval(run, env.MARKETS_SCRAPE_INTERVAL_SECONDS * 1000);

  console.log(
    `[markets] auto-fetch every ${env.MARKETS_SCRAPE_INTERVAL_SECONDS} sec from ${configuredSources().length} source(s)`,
  );
}

export const stopMarketScraper = () => {
  if (initialTimer) clearTimeout(initialTimer);
  if (timer) clearInterval(timer);
  initialTimer = undefined;
  timer = undefined;
};