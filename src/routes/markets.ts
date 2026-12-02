import { Router } from 'express';
import { collection } from '../db/mongo.js';

const r = Router();

/** GET /api/v1/markets — only markets the admin has switched ON. */
r.get('/', async (_req, res) => {
  const docs = await collection('markets').find({ visible: true }).sort({ sortOrder: 1, name: 1 }).toArray();
  const updatedAt = docs.reduce<Date | null>((max, d: any) => (!max || d.updatedAt > max ? d.updatedAt : max), null);
  res.set('Cache-Control', 'public, max-age=15');
  res.json({
    items: docs.map((d: any) => ({
      id: d.id, name: d.displayName || d.name, time: d.time ?? '',
      openPanna: d.openPanna ?? '', jodi: d.jodi ?? '', closePanna: d.closePanna ?? '',
      result: d.result ?? '', updatedAt: d.resultUpdatedAt ?? d.updatedAt,
    })),
    total: docs.length,
    updatedAt,
  });
});

export default r;