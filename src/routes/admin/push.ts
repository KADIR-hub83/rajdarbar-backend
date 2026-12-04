import { Router } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { collection } from '../../db/mongo.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { idParam, offsetOf, paged, pageQ, plainText } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import { audit } from '../../services/audit.js';
import {
  createCampaignRecord, fcmStatus, getTemplate, ROUTE_RE, ROUTES, runCampaign, TEMPLATE_DEFAULTS, TEMPLATE_KEYS, TEMPLATE_VARS, type TemplateKey,
} from '../../services/push.js';

const r = Router();
const perm = can('notifications.write');

const imageUrl = z.string().trim().max(500).refine((u) => /^https:\/\/\S+$/i.test(u), 'Image link must start with https://');
const route = z.string().trim().regex(ROUTE_RE, 'Unknown screen');

/* ───── overview / setup status ───── */
r.get('/status', perm, async (_req, res) => {
  const d = collection('push_devices');
  const [total, active, android, ios, linked] = await Promise.all([
    d.countDocuments({}),
    d.countDocuments({ invalidAt: null }),
    d.countDocuments({ invalidAt: null, platform: 'android' }),
    d.countDocuments({ invalidAt: null, platform: 'ios' }),
    d.distinct('userId', { invalidAt: null, userId: { $ne: null } }),
  ]);
  res.json({
    fcm: fcmStatus(),
    imageUpload: !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY),
    devices: { total, active, android, ios, users: linked.length },
    routes: ROUTES,
    variables: TEMPLATE_VARS,
  });
});

/* ───── find users to target ───── */
r.get('/users', perm, async (req, res) => {
  const q = z.string().trim().min(1).max(60).parse(req.query.q);
  const esc = q.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const or: any[] = [{ usernameLower: { $regex: esc } }, { emailLower: { $regex: esc } }, { mobile: { $regex: esc } }];
  if (/^\d+$/.test(q) && q.length < 10) or.push({ id: Number(q) });

  const users = await collection('users').find({ deletedAt: null, $or: or }, { projection: { id: 1, username: 1, email: 1, mobile: 1 } }).limit(15).toArray();
  const counts = users.length
    ? await collection('push_devices').aggregate([
      { $match: { userId: { $in: users.map((u: any) => u.id) }, invalidAt: null } },
      { $group: { _id: '$userId', n: { $sum: 1 } } },
    ]).toArray()
    : [];
  const n = new Map<number, number>(counts.map((c: any) => [c._id as number, c.n as number]));
  res.json({ items: users.map((u: any) => ({ id: u.id, username: u.username, email: u.email ?? null, mobile: u.mobile ?? null, devices: n.get(u.id) ?? 0 })) });
});

/* ───── image upload (same Supabase bucket the profile photos use) ───── */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)
    ? cb(null, true) : cb(new HttpError(400, 'IMAGE_INVALID_TYPE', 'Only JPG, PNG and WEBP images are allowed'))),
});

r.post('/upload', perm, upload.single('image'), async (req, res) => {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) throw new HttpError(500, 'STORAGE_NOT_CONFIGURED', 'Image storage is not configured – paste an https image link instead');
  if (!req.file) throw new HttpError(400, 'IMAGE_REQUIRED', 'Please choose an image');

  const ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as Record<string, string>)[req.file.mimetype];
  const bucket = 'rajdarbar-profile-photo'; // public bucket that already exists for avatars
  const base = env.SUPABASE_URL.replace(/\/+$/, '');
  const path = `push/${randomUUID()}.${ext}`;

  const up = await fetch(`${base}/storage/v1/object/${bucket}/${path}`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': req.file.mimetype, 'x-upsert': 'true' },
    body: new Uint8Array(req.file.buffer),
  });
  if (!up.ok) { console.error('push image upload failed', await up.text()); throw new HttpError(502, 'IMAGE_UPLOAD_FAILED', 'Could not upload the image'); }
  res.status(201).json({ url: `${base}/storage/v1/object/public/${bucket}/${path}` });
});

/* ───── automatic notification templates ───── */
const tplView = (t: any) => ({
  key: t.key as TemplateKey,
  label: TEMPLATE_DEFAULTS[t.key as TemplateKey].label,
  when: TEMPLATE_DEFAULTS[t.key as TemplateKey].when,
  enabled: !!t.enabled, title: t.title, body: t.body, image_url: t.imageUrl || '', route: t.route || '', sent_count: t.sentCount ?? 0, updated_at: t.updatedAt ?? null,
});

r.get('/templates', perm, async (_req, res) => {
  const items = await Promise.all(TEMPLATE_KEYS.map((k) => getTemplate(k)));
  res.json({ items: items.map(tplView) });
});

r.put('/templates/:key', perm, async (req, res) => {
  const key = z.enum(TEMPLATE_KEYS).parse(req.params.key);
  const b = z.object({
    enabled: z.boolean(),
    title: plainText(1, 120),
    body: plainText(1, 300),
    imageUrl: imageUrl.nullable().optional().or(z.literal('')),
    route: route.nullable().optional().or(z.literal('')),
  }).parse(req.body);

  await getTemplate(key);
  await collection('push_templates').updateOne({ key }, { $set: { enabled: b.enabled, title: b.title, body: b.body, imageUrl: b.imageUrl || '', route: b.route || '', updatedAt: new Date(), updatedBy: req.admin!.id } });
  await audit(req, 'push.template.update', { type: 'push_template', id: key }, { enabled: b.enabled });
  res.json(tplView(await getTemplate(key)));
});

/* ───── manual campaigns ───── */
const Audience = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }),
  z.object({ type: z.literal('registered') }),
  z.object({ type: z.literal('users'), userIds: z.array(z.number().int().positive()).min(1).max(500) }),
  z.object({ type: z.literal('market_bidders'), marketId: z.number().int().positive() }),
]);

r.post('/campaigns', perm, async (req, res) => {
  const b = z.object({
    title: plainText(2, 65),
    body: plainText(2, 240),
    imageUrl: imageUrl.nullable().optional().or(z.literal('')),
    route: route.nullable().optional().or(z.literal('')),
    audience: Audience,
    test: z.boolean().optional(),
  }).parse(req.body);

  if (b.audience.type === 'market_bidders' && !(await collection('markets').findOne({ id: b.audience.marketId }))) throw notFound('Market not found');

  const id = await createCampaignRecord({
    kind: b.test ? 'test' : 'manual', title: b.title, body: b.body, imageUrl: b.imageUrl || '', route: b.route || '',
    audience: b.audience, createdBy: req.admin!.id,
  });
  await audit(req, 'push.send', { type: 'push_campaign', id }, { title: b.title, audience: b.audience.type });

  setImmediate(() => { void runCampaign(id); }); // sending continues in the background
  res.status(201).json({ id });
});

const view = (c: any, admins: Map<number, string>) => ({
  id: c.id, kind: c.kind, title: c.title, body: c.body, image_url: c.imageUrl || '', route: c.route || '',
  audience: c.audience?.type ?? 'all', audience_detail: c.audience ?? null, market_name: c.marketName ?? null,
  status: c.status, targets: c.targets ?? 0, sent: c.sent ?? 0, failed: c.failed ?? 0, invalid: c.invalid ?? 0, error: c.error ?? null,
  created_at: c.createdAt, finished_at: c.finishedAt ?? null, created_by: c.createdBy ? admins.get(c.createdBy) ?? `#${c.createdBy}` : 'Automatic',
});

async function adminNames(items: any[]) {
  const ids = [...new Set(items.map((c) => c.createdBy).filter((x) => x != null))];
  const rows = ids.length ? await collection('admins').find({ id: { $in: ids } }, { projection: { id: 1, name: 1 } }).toArray() : [];
  return new Map<number, string>(rows.map((a: any) => [a.id as number, a.name as string]));
}

r.get('/campaigns', perm, async (req, res) => {
  const p = pageQ.extend({ kind: z.enum(['manual', 'auto']).optional() }).parse(req.query);
  const filter: any = p.kind === 'manual' ? { kind: { $in: ['manual', 'test'] } } : p.kind === 'auto' ? { kind: { $in: ['open_result', 'close_result'] } } : {};
  const [total, items] = await Promise.all([
    collection('push_campaigns').countDocuments(filter),
    collection('push_campaigns').find(filter).sort({ id: -1 }).skip(offsetOf(p)).limit(p.pageSize).toArray(),
  ]);
  const names = await adminNames(items);
  res.json(paged(items.map((c: any) => view(c, names)), total, p));
});

r.get('/campaigns/:id', perm, async (req, res) => {
  const c = await collection('push_campaigns').findOne({ id: idParam(req) });
  if (!c) throw notFound('Notification not found');
  res.json(view(c, await adminNames([c])));
});

export default r;