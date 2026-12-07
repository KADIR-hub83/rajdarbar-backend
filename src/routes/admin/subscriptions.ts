import { Router } from 'express';
import { collection, nextId } from '../../db/mongo.js';
import { HttpError } from '../../lib/errors.js';

const router = Router();

const slugify = (value: string) =>
  value.toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);

function validate(body: any) {
  const name = String(body?.name ?? '').trim();
  const paymentPaise = Number(body?.paymentPaise);
  const creditPaise = Number(body?.creditPaise);
  const sortOrder = Number(body?.sortOrder ?? 0);

  if (name.length < 2 || name.length > 60)
    throw new HttpError(400, 'INVALID_NAME', 'Package name must be 2–60 characters');

  if (!Number.isSafeInteger(paymentPaise) || paymentPaise < 100 || paymentPaise > 100000000)
    throw new HttpError(400, 'INVALID_PAYMENT', 'Payment amount must be ₹1 to ₹10,00,000');

  if (!Number.isSafeInteger(creditPaise) || creditPaise < 0 || creditPaise > 100000000)
    throw new HttpError(400, 'INVALID_CREDIT', 'Invalid wallet credit amount');

  if (!Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000)
    throw new HttpError(400, 'INVALID_SORT', 'Invalid sort order');

  return {
    name,
    slug: slugify(name),
    paymentPaise,
    creditPaise,
    description: String(body?.description ?? '').trim().slice(0, 300),
    sortOrder,
  };
}

// List fund packages
router.get('/', async (_req, res) => {
  const items = await collection('fund_packages')
    .find({ deletedAt: null })
    .sort({ sortOrder: 1, createdAt: -1 })
    .toArray();

  return res.json({
    items: items.map((p: any) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      paymentPaise: p.paymentPaise,
      creditPaise: p.creditPaise,
      description: p.description,
      sortOrder: p.sortOrder,
      isActive: p.isActive,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    })),
  });
});

// Create package
router.post('/', async (req, res) => {
  const data = validate(req.body);

  const duplicate = await collection('fund_packages').findOne({
    slug: data.slug,
    deletedAt: null,
  });
  if (duplicate) throw new HttpError(409, 'PACKAGE_EXISTS', 'Package name already exists');

  const now = new Date();
  const item = {
    id: await nextId('fund_packages'),
    ...data,
    currency: 'INR',
    isActive: req.body?.isActive !== false,
    createdBy: req.admin!.id,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };

  await collection('fund_packages').insertOne(item);
  return res.status(201).json({ ok: true, item });
});

// Edit package
router.patch('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1)
    throw new HttpError(400, 'INVALID_ID', 'Invalid package ID');

  const old: any = await collection('fund_packages').findOne({ id, deletedAt: null });
  if (!old) throw new HttpError(404, 'PACKAGE_NOT_FOUND', 'Package not found');

  const data = validate({
    name: req.body?.name ?? old.name,
    paymentPaise: req.body?.paymentPaise ?? old.paymentPaise,
    creditPaise: req.body?.creditPaise ?? old.creditPaise,
    description: req.body?.description ?? old.description,
    sortOrder: req.body?.sortOrder ?? old.sortOrder,
  });

  const duplicate = await collection('fund_packages').findOne({
    slug: data.slug,
    id: { $ne: id },
    deletedAt: null,
  });
  if (duplicate) throw new HttpError(409, 'PACKAGE_EXISTS', 'Another package uses this name');

  await collection('fund_packages').updateOne(
    { id, deletedAt: null },
    { $set: { ...data, updatedAt: new Date(), updatedBy: req.admin!.id } },
  );

  return res.json({ ok: true, item: await collection('fund_packages').findOne({ id }) });
});

// Enable/disable
router.patch('/:id/status', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || typeof req.body?.isActive !== 'boolean')
    throw new HttpError(400, 'INVALID_STATUS', 'Provide package ID and isActive');

  const result = await collection('fund_packages').updateOne(
    { id, deletedAt: null },
    { $set: { isActive: req.body.isActive, updatedAt: new Date(), updatedBy: req.admin!.id } },
  );

  if (!result.matchedCount) throw new HttpError(404, 'PACKAGE_NOT_FOUND', 'Package not found');
  return res.json({ ok: true, id, isActive: req.body.isActive });
});

// Soft delete
router.delete('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1)
    throw new HttpError(400, 'INVALID_ID', 'Invalid package ID');

  const result = await collection('fund_packages').updateOne(
    { id, deletedAt: null },
    { $set: { isActive: false, deletedAt: new Date(), updatedAt: new Date(), updatedBy: req.admin!.id } },
  );

  if (!result.matchedCount) throw new HttpError(404, 'PACKAGE_NOT_FOUND', 'Package not found');
  return res.json({ ok: true });
});

// Keep old payment history endpoint available
router.get('/payments', async (req, res) => {
  const page = Math.max(1, Math.min(100000, Number(req.query.page) || 1));
  const pageSize = Math.max(1, Math.min(100, Number(req.query.pageSize) || 20));
  const status = String(req.query.status || '');
  const filter: Record<string, unknown> = {};

  if (['pending', 'success', 'failed'].includes(status)) filter.status = status;

  const rows = await collection('subscription_payments')
    .find(filter).sort({ createdAt: -1 })
    .skip((page - 1) * pageSize).limit(pageSize).toArray();

  const total = await collection('subscription_payments').countDocuments(filter);
  return res.json({ items: rows, page, pageSize, total, totalPages: Math.ceil(total / pageSize) });
});

export default router;
