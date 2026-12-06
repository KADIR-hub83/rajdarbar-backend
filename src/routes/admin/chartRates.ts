import { Router } from 'express';
import { z } from 'zod';
import { collection } from '../../db/mongo.js';
import { offsetOf, paged, pageQ } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import { audit } from '../../services/audit.js';
import { deleteCustomCategory, getAdminRates, KEY_RE, MAX_REWARD, MAX_STAKE, publishRates } from '../../services/chartRates.js';

const r = Router();

const item = z.object({
  key: z.string().regex(KEY_RE),
  label: z.string().trim().min(2).max(40).refine((s) => !/[<>]/.test(s), 'Angle brackets are not allowed'),
  group: z.enum(['single', 'jodi', 'panna', 'sangam']),
  stake: z.number().int().min(1).max(MAX_STAKE),
  reward: z.number().int().min(1).max(MAX_REWARD),
  enabled: z.boolean(),
  sortOrder: z.number().int().min(0).max(1000),
}).strict();

r.get('/', can('chartrates.read'), async (_req, res) => res.json(await getAdminRates()));

r.put('/', can('chartrates.write'), async (req, res) => {
  const b = z.object({
    expectedVersion: z.number().int().min(0),
    note: z.string().trim().max(200).optional(),
    items: z.array(item).min(1).max(40),
  }).strict().parse(req.body);

  const version = await publishRates(req.admin!.id, b.items, b.expectedVersion, b.note);
  await audit(req, 'chart_rates.publish', { type: 'chart_rates', id: version }, { count: b.items.length, note: b.note ?? null });
  res.json({ ok: true, ...(await getAdminRates()) });
});

r.delete('/:key', can('chartrates.write'), async (req, res) => {
  const key = z.string().regex(KEY_RE).parse(req.params.key);
  await deleteCustomCategory(req.admin!.id, key);
  await audit(req, 'chart_rates.delete_category', { type: 'chart_rate', id: key });
  res.json({ ok: true, ...(await getAdminRates()) });
});

r.get('/history', can('chartrates.read'), async (req, res) => {
  const p = pageQ.parse(req.query);
  const [total, rows] = await Promise.all([
    collection('chart_rate_history').estimatedDocumentCount(),
    collection('chart_rate_history').find({}, { projection: { _id: 0 } }).sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray(),
  ]);
  const ids = [...new Set(rows.map((x: any) => x.adminId).filter((x: any) => x != null))];
  const admins = ids.length
    ? await collection('admins').find({ id: { $in: ids } }, { projection: { id: 1, name: 1, email: 1, _id: 0 } }).toArray()
    : [];
  const by = new Map(admins.map((a: any) => [a.id, a]));
  res.json(paged(rows.map((x: any) => ({ ...x, admin: by.get(x.adminId) ?? null })), total, p));
});

export default r;