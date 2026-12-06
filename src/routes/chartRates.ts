import { createHash } from 'node:crypto';
import { Router } from 'express';
import { getPublishedRates } from '../services/chartRates.js';

const r = Router();

/** GET /api/v1/chart-rates — public, shared-cache, ETag so unchanged polls cost ~0 bytes. */
r.get('/', async (req, res) => {
  const payload = await getPublishedRates();
  const etag = `"cr-${payload.version}-${createHash('sha1').update(JSON.stringify(payload.items)).digest('hex').slice(0, 12)}"`;
  res.set('Cache-Control', 'public, max-age=5, s-maxage=10, stale-while-revalidate=30');
  res.set('ETag', etag);
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.json(payload);
});

export default r;