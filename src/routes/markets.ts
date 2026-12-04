import { Router } from 'express';
import { collection } from '../db/mongo.js';
import { isHoliday } from '../services/marketDay.js';

const r = Router();

/**
 * GET /api/v1/markets — only markets the admin has switched ON.
 * `result` is the raw number the source shows; `resultAt` says WHEN it arrived, so the app can tell
 * whether it is today's number or an old one (and label it Today / Yesterday).
 */
r.get('/', async (_req, res) => {
  const docs = await collection('markets').find({ visible: true }).sort({ sortOrder: 1, name: 1 }).toArray();
  const updatedAt = docs.reduce<Date | null>((max, d: any) => (!max || d.updatedAt > max ? d.updatedAt : max), null);
  const now = Date.now();
  res.set('Cache-Control', 'public, max-age=15');
  res.json({
    items: docs.map((d: any) => ({
      id: d.id, name: d.displayName || d.name, time: d.time ?? '',
      openPanna: d.openPanna ?? '', jodi: d.jodi ?? '', closePanna: d.closePanna ?? '',
      result: d.result ?? '',
      resultAt: d.resultUpdatedAt ?? null,
      prevResult: d.prevResult ?? '', prevResultAt: d.prevResultAt ?? null,
      holiday: isHoliday(d, now),
      updatedAt: d.resultUpdatedAt ?? d.updatedAt,
    })),
    total: docs.length,
    updatedAt,
  });
});

export default r;