import { Router } from 'express';
import { z } from 'zod';
import { collection, isMongoDuplicateKey, nextId } from '../../db/mongo.js';
import { badRequest, conflict, notFound, tooMany } from '../../lib/errors.js';
import { invalidate } from '../../lib/cache.js';
import { emitActivity } from '../../lib/events.js';
import { idParam, plainText } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import { audit } from '../../services/audit.js';
import { buildResult, marketKey } from '../../services/market-parser.js';
import { getScrapeStatus, scrapeNow } from '../../services/market-scraper.js';
import { isHoliday, todaysResult } from '../../services/marketDay.js';

const r = Router();

const panna = z.union([z.string().trim().regex(/^\d{3}$/, 'Panna must be 3 digits'), z.literal('')]);
const jodiS = z.union([z.string().trim().regex(/^\d{1,2}$/, 'Jodi must be 1 or 2 digits'), z.literal('')]);
const resultFields = { openPanna: panna.optional(), jodi: jodiS.optional(), closePanna: panna.optional() };

const view = (m: any) => ({
  id: m.id, name: m.name, displayName: m.displayName ?? null, time: m.time ?? '',
  openPanna: m.openPanna ?? '', jodi: m.jodi ?? '', closePanna: m.closePanna ?? '', result: m.result ?? '',
  source: m.source, resultMode: m.resultMode, visible: !!m.visible, sortOrder: m.sortOrder ?? 0,
  holiday: !!m.holiday, offDays: m.offDays ?? [], holidayToday: isHoliday(m), resultIsToday: !!todaysResult(m),
  prevResult: m.prevResult ?? '', prevResultAt: m.prevResultAt ?? null,
  lastSeenAt: m.lastSeenAt ?? null, resultUpdatedAt: m.resultUpdatedAt ?? null, updatedAt: m.updatedAt, createdAt: m.createdAt,
});

const checkParts = (o?: string, j?: string, c?: string) => {
  if ((j || c) && !o) throw badRequest('Open panna is required when jodi or close panna is set');
  if (c && !j) throw badRequest('Jodi is required when close panna is set');
};

// List every market (fetched + custom) with scraper status
r.get('/', can('markets.read'), async (req, res) => {
  const q = z.object({
    search: z.string().trim().max(60).optional(),
    visible: z.enum(['true', 'false']).optional(),
    source: z.enum(['scraped', 'custom']).optional(),
  }).parse(req.query);
  const filter: Record<string, any> = {};
  if (q.search) filter.name = { $regex: q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  if (q.visible) filter.visible = q.visible === 'true';
  if (q.source) filter.source = q.source;
  const docs = await collection('markets').find(filter).sort({ sortOrder: 1, name: 1 }).toArray();
  res.json({ items: docs.map(view), total: docs.length, scraper: await getScrapeStatus() });
});

// Fetch markets from the source websites right now
let lastManual = 0;
r.post('/refresh', can('markets.write'), async (req, res) => {
  if (Date.now() - lastManual < 20_000) throw tooMany('Please wait a few seconds before fetching again');
  lastManual = Date.now();
  const s = await scrapeNow('manual');
  await audit(req, 'market.fetch', undefined, { status: s.status, found: s.found, created: s.created, updated: s.updated });
  res.json({ ok: s.status === 'success', ...s });
});

// Recent fetch history
r.get('/logs', can('markets.read'), async (_req, res) => {
  const logs = await collection('market_scrape_logs').find({}).sort({ createdAt: -1 }).limit(30).toArray();
  res.json({ items: logs.map((l: any) => ({ id: l.id, status: l.status, trigger: l.trigger, found: l.found, created: l.created, updated: l.updated, sources: l.sources, at: l.createdAt })) });
});

// Create a custom (manually managed) market
r.post('/', can('markets.write'), async (req, res) => {
  const b = z.object({
    name: plainText(3, 40), time: plainText(0, 40).default(''), visible: z.boolean().default(true), ...resultFields,
  }).parse(req.body);
  checkParts(b.openPanna, b.jodi, b.closePanna);
  const now = new Date();
  const result = buildResult(b.openPanna, b.jodi, b.closePanna);
  const doc = {
    id: await nextId('markets'), key: marketKey(b.name), name: b.name, displayName: null, time: b.time,
    openPanna: b.openPanna ?? '', jodi: b.jodi ?? '', closePanna: b.closePanna ?? '', result,
    source: 'custom', resultMode: 'manual', visible: b.visible, sortOrder: 0,
    lastSeenAt: null, resultUpdatedAt: result ? now : null, createdAt: now, updatedAt: now,
  };
  try { await collection('markets').insertOne(doc); }
  catch (e) { if (isMongoDuplicateKey(e)) throw conflict('A market with this name already exists', 'MARKET_EXISTS'); throw e; }
  await audit(req, 'market.create', { type: 'market', id: doc.id }, { name: b.name });
  await invalidate('markets:public:snapshot:v1');
  emitActivity('markets');
  res.status(201).json(view(doc));
});

// Show / hide many at once
r.post('/bulk-visibility', can('markets.write'), async (req, res) => {
  const b = z.object({ ids: z.array(z.number().int().positive()).min(1).max(500), visible: z.boolean() }).parse(req.body);
  const out = await collection('markets').updateMany({ id: { $in: b.ids } }, { $set: { visible: b.visible, updatedAt: new Date(), updatedBy: req.admin?.id ?? null } });
  await audit(req, 'market.bulk_visibility', undefined, { count: out.modifiedCount, visible: b.visible });
  await invalidate('markets:public:snapshot:v1');
  emitActivity('markets');
  res.json({ ok: true, modified: out.modifiedCount });
});

// Edit one market: visibility, display name, order, time, result
r.patch('/:id', can('markets.write'), async (req, res) => {
  const id = idParam(req);
  const b = z.object({
    visible: z.boolean().optional(),
    displayName: z.union([plainText(1, 40), z.null()]).optional(),
    sortOrder: z.number().int().min(0).max(9999).optional(),
    time: plainText(0, 40).optional(),
    resultMode: z.enum(['auto', 'manual']).optional(),
    holiday: z.boolean().optional(),
    offDays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    ...resultFields,
  }).parse(req.body);

  const m: any = await collection('markets').findOne({ id });
  if (!m) throw notFound('Market not found');

  const now = new Date();
  const set: Record<string, any> = { updatedAt: now, updatedBy: req.admin?.id ?? null };
  if (b.visible !== undefined) set.visible = b.visible;
  if (b.displayName !== undefined) set.displayName = b.displayName;
  if (b.sortOrder !== undefined) set.sortOrder = b.sortOrder;
  if (b.time !== undefined) set.time = b.time;
  if (b.holiday !== undefined) set.holiday = b.holiday;
  if (b.offDays !== undefined) set.offDays = [...new Set(b.offDays)].sort();

  const touchesResult = b.openPanna !== undefined || b.jodi !== undefined || b.closePanna !== undefined;
  if (touchesResult) {
    const o = b.openPanna ?? m.openPanna, j = b.jodi ?? m.jodi, c = b.closePanna ?? m.closePanna;
    checkParts(o, j, c);
    Object.assign(set, { openPanna: o ?? '', jodi: j ?? '', closePanna: c ?? '', result: buildResult(o, j, c), resultUpdatedAt: now });
    if (m.source === 'scraped') set.resultMode = 'manual';     // manual entry stops the scraper overwriting it
  } else if (b.resultMode !== undefined && m.source === 'scraped') {
    set.resultMode = b.resultMode;                             // 'auto' hands the result back to the scraper
  }

  await collection('markets').updateOne({ id }, { $set: set });
  const { updatedAt: _u, updatedBy: _b, ...changes } = set;
  await audit(req, 'market.update', { type: 'market', id }, { name: m.name, ...changes });
  await invalidate('markets:public:snapshot:v1');
  emitActivity('markets');
  res.json(view({ ...m, ...set }));
});

// Delete — only custom markets. Fetched ones would simply reappear, so hide them instead.
r.delete('/:id', can('markets.write'), async (req, res) => {
  const id = idParam(req);
  const m: any = await collection('markets').findOne({ id });
  if (!m) throw notFound('Market not found');
  if (m.source !== 'custom') throw conflict('Fetched markets cannot be deleted — hide it instead', 'MARKET_NOT_DELETABLE');
  await collection('markets').deleteOne({ id });
  await audit(req, 'market.delete', { type: 'market', id }, { name: m.name });
  await invalidate('markets:public:snapshot:v1');
  emitActivity('markets');
  res.json({ ok: true });
});

export default r;