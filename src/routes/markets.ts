import { Router } from 'express';
import { collection } from '../db/mongo.js';
import { cached } from '../lib/cache.js';
import { isHoliday } from '../services/marketDay.js';

const r = Router();

const PUBLIC_MARKETS_CACHE_KEY = 'markets:public:snapshot:v1';
const PUBLIC_MARKETS_CACHE_TTL_SECONDS = 25;

/**
 * GET /api/v1/markets
 * Serve a shared cached snapshot instead of querying MongoDB on every request.
 */
r.get('/', async (_req, res) => {
  const payload = await cached(
    PUBLIC_MARKETS_CACHE_KEY,
    PUBLIC_MARKETS_CACHE_TTL_SECONDS,
    async () => {
      const docs = await collection('markets')
        .find({ visible: true })
        .sort({ sortOrder: 1, name: 1 })
        .toArray();

      const updatedAt = docs.reduce<Date | null>(
        (max, d: any) => (!max || d.updatedAt > max ? d.updatedAt : max),
        null,
      );

      const now = Date.now();

      return {
        items: docs.map((d: any) => ({
          id: d.id,
          name: d.displayName || d.name,
          time: d.time ?? '',
          openPanna: d.openPanna ?? '',
          jodi: d.jodi ?? '',
          closePanna: d.closePanna ?? '',
          result: d.result ?? '',
          resultAt: d.resultUpdatedAt ?? null,
          prevResult: d.prevResult ?? '',
          prevResultAt: d.prevResultAt ?? null,
          holiday: isHoliday(d, now),
          updatedAt: d.resultUpdatedAt ?? d.updatedAt,
        })),
        total: docs.length,
        updatedAt,
      };
    },
  );

  res.set(
    'Cache-Control',
    'public, max-age=5, s-maxage=10, stale-while-revalidate=20',
  );

  res.json(payload);
});

export default r;
