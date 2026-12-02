
import { Router } from 'express';
import { collection, nextId } from '../../db/mongo.js';
import { HttpError } from '../../lib/errors.js';
import { ensureDefaultSubscriptionPlans } from '../subscriptions.js';

const router = Router();

const slugify = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);

const validatePlan = (body: any) => {
  const name = String(body?.name || '').trim();
  const description = String(body?.description || '').trim();
  const pricePaise = Number(body?.pricePaise);
  const durationDays = Number(body?.durationDays);
  const sortOrder = Number(body?.sortOrder ?? 0);
  const benefits = Array.isArray(body?.benefits)
    ? body.benefits.map((item: unknown) => String(item).trim()).filter(Boolean).slice(0, 10)
    : [];

  if (name.length < 2 || name.length > 60) {
    throw new HttpError(400, 'INVALID_NAME', 'Plan name must be 2–60 characters');
  }

  if (
    !Number.isSafeInteger(pricePaise) ||
    pricePaise < 100 ||
    pricePaise > 100000000
  ) {
    throw new HttpError(400, 'INVALID_PRICE', 'Enter a valid price in paise');
  }

  if (
    !Number.isSafeInteger(durationDays) ||
    durationDays < 1 ||
    durationDays > 3650
  ) {
    throw new HttpError(400, 'INVALID_DURATION', 'Duration must be 1–3650 days');
  }

  if (!Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000) {
    throw new HttpError(400, 'INVALID_SORT_ORDER', 'Invalid sort order');
  }

  return {
    name,
    slug: slugify(name),
    description: description.slice(0, 300),
    pricePaise,
    durationDays,
    sortOrder,
    benefits,
  };
};

// List and seed initial plans.
router.get('/', async (_req, res) => {
  await ensureDefaultSubscriptionPlans();

  const items = await collection('subscription_plans')
    .find({ deletedAt: null })
    .sort({ sortOrder: 1, createdAt: -1 })
    .toArray();

  return res.json({
    items: items.map((plan: any) => ({
      id: plan.id,
      name: plan.name,
      slug: plan.slug,
      description: plan.description,
      pricePaise: plan.pricePaise,
      durationDays: plan.durationDays,
      sortOrder: plan.sortOrder,
      benefits: plan.benefits || [],
      isActive: plan.isActive,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    })),
  });
});

// Create a plan.
router.post('/', async (req, res) => {
  const data = validatePlan(req.body);

  const duplicate = await collection('subscription_plans').findOne({
    slug: data.slug,
    deletedAt: null,
  });

  if (duplicate) {
    throw new HttpError(409, 'PLAN_EXISTS', 'A plan with this name already exists');
  }

  const now = new Date();

  const plan = {
    id: await nextId('subscription_plans'),
    ...data,
    currency: 'INR',
    isActive: req.body?.isActive !== false,
    createdBy: req.admin!.id,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };

  await collection('subscription_plans').insertOne(plan);

  return res.status(201).json({ ok: true, item: plan });
});

// Edit name, description, price, duration, benefits or ordering.
router.patch('/:id', async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isSafeInteger(id) || id < 1) {
    throw new HttpError(400, 'INVALID_ID', 'Invalid plan ID');
  }

  const existing = await collection('subscription_plans').findOne({
    id,
    deletedAt: null,
  });

  if (!existing) {
    throw new HttpError(404, 'PLAN_NOT_FOUND', 'Plan not found');
  }

  const data = validatePlan({
    name: req.body?.name ?? existing.name,
    description: req.body?.description ?? existing.description,
    pricePaise: req.body?.pricePaise ?? existing.pricePaise,
    durationDays: req.body?.durationDays ?? existing.durationDays,
    sortOrder: req.body?.sortOrder ?? existing.sortOrder,
    benefits: req.body?.benefits ?? existing.benefits,
  });

  const duplicate = await collection('subscription_plans').findOne({
    slug: data.slug,
    id: { $ne: id },
    deletedAt: null,
  });

  if (duplicate) {
    throw new HttpError(409, 'PLAN_EXISTS', 'Another plan uses this name');
  }

  await collection('subscription_plans').updateOne(
    { id, deletedAt: null },
    {
      $set: {
        ...data,
        updatedAt: new Date(),
        updatedBy: req.admin!.id,
      },
    },
  );

  const updated = await collection('subscription_plans').findOne({ id });

  return res.json({ ok: true, item: updated });
});

// Activate or deactivate a plan.
router.patch('/:id/status', async (req, res) => {
  const id = Number(req.params.id);
  const isActive = req.body?.isActive;

  if (!Number.isSafeInteger(id) || id < 1 || typeof isActive !== 'boolean') {
    throw new HttpError(400, 'INVALID_STATUS', 'Provide a valid plan ID and isActive boolean');
  }

  const result = await collection('subscription_plans').updateOne(
    { id, deletedAt: null },
    {
      $set: {
        isActive,
        updatedAt: new Date(),
        updatedBy: req.admin!.id,
      },
    },
  );

  if (!result.matchedCount) {
    throw new HttpError(404, 'PLAN_NOT_FOUND', 'Plan not found');
  }

  return res.json({ ok: true, id, isActive });
});

// Soft-delete. Existing purchased subscriptions remain unchanged.
router.delete('/:id', async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isSafeInteger(id) || id < 1) {
    throw new HttpError(400, 'INVALID_ID', 'Invalid plan ID');
  }

  const result = await collection('subscription_plans').updateOne(
    { id, deletedAt: null },
    {
      $set: {
        isActive: false,
        deletedAt: new Date(),
        updatedAt: new Date(),
        updatedBy: req.admin!.id,
      },
    },
  );

  if (!result.matchedCount) {
    throw new HttpError(404, 'PLAN_NOT_FOUND', 'Plan not found');
  }

  return res.json({ ok: true });
});

// Payment history for admins.
router.get('/payments', async (req, res) => {
  const page = Math.max(1, Math.min(100000, Number(req.query.page) || 1));
  const pageSize = Math.max(1, Math.min(100, Number(req.query.pageSize) || 20));
  const status = String(req.query.status || '');

  const filter: Record<string, unknown> = {};

  if (['pending', 'success', 'failed'].includes(status)) {
    filter.status = status;
  }

  const payments = await collection('subscription_payments')
    .find(filter)
    .sort({ createdAt: -1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .toArray();

  const total = await collection('subscription_payments').countDocuments(filter);

  return res.json({
    items: payments.map((payment: any) => ({
      id: payment.id,
      txnid: payment.txnid,
      userId: payment.userId,
      planId: payment.planId,
      planName: payment.planName,
      amountPaise: payment.amountPaise,
      status: payment.status,
      paymentProvider: payment.paymentProvider,
      payuPaymentId: payment.payuPaymentId || null,
      createdAt: payment.createdAt,
      verifiedAt: payment.verifiedAt || null,
    })),
    page,
    pageSize,
    total,
    totalPages: Math.ceil(total / pageSize),
  });
});

export default router;
