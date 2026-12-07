
import { Router } from 'express';
import { collection } from '../../db/mongo.js';
import { HttpError } from '../../lib/errors.js';
import { settleDeposit } from '../deposits.js';

const router = Router();

const IST = '+05:30';

/** from/to 'YYYY-MM-DD' (IST) -> [start, endExclusive) */
function range(q: any) {
  const ok = (s: unknown) =>
    typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

  const filter: any = {};

  if (ok(q.from) || ok(q.to)) {
    filter.createdAt = {};

    if (ok(q.from)) {
      filter.createdAt.$gte = new Date(`${q.from}T00:00:00${IST}`);
    }

    if (ok(q.to)) {
      const end = new Date(`${q.to}T00:00:00${IST}`);
      end.setDate(end.getDate() + 1);
      filter.createdAt.$lt = end;
    }
  }

  return filter;
}

/**
 * POST /admin/funds/:id/recheck
 * Manually verify a stuck deposit with PayU.
 */
router.post('/:id/recheck', async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isSafeInteger(id) || id < 1) {
    throw new HttpError(400, 'INVALID_ID', 'Invalid deposit ID');
  }

  const d: any = await collection('deposits').findOne({ id });

  if (!d) {
    throw new HttpError(404, 'NOT_FOUND', 'Deposit not found');
  }

  const status = await settleDeposit(d);

  const fresh: any = await collection('deposits').findOne({ id: d.id });

  return res.json({
    ok: true,
    status: fresh?.status ?? status,
    needs_review: !!fresh?.needsReview,
  });
});

// GET /admin/funds/summary?from=&to=
router.get('/summary', async (req, res) => {
  const rows = await collection('deposits')
    .aggregate([
      { $match: range(req.query) },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          amountPaise: { $sum: '$amountPaise' },
        },
      },
    ])
    .toArray();

  const by = (s: string) => rows.find((r: any) => r._id === s);

  const success = by('success');
  const pending = by('pending');

  // "Total added" = sirf successful deposits
  return res.json({
    total_amount: (success?.amountPaise ?? 0) / 100,
    count: success?.count ?? 0,
    pending_count: pending?.count ?? 0,
    pending_amount: (pending?.amountPaise ?? 0) / 100,
  });
});

// GET /admin/funds?from=&to=&status=&page=&pageSize=
router.get('/', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));

  const filter: any = range(req.query);

  const status = String(req.query.status || '');

  if (['pending', 'success', 'failed'].includes(status)) {
    filter.status = status;
  }

  const [rows, total] = await Promise.all([
    collection('deposits')
      .find(filter, { projection: { checkoutFields: 0 } })
      .sort({ id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray(),

    collection('deposits').countDocuments(filter),
  ]);

  const ids = [...new Set(rows.map((r: any) => r.userId))];

  const users = ids.length
    ? await collection('users')
        .find(
          { id: { $in: ids } },
          { projection: { id: 1, username: 1 } },
        )
        .toArray()
    : [];

  const name = new Map(users.map((u: any) => [u.id, u.username]));

  return res.json({
    items: rows.map((d: any) => ({
      id: d.id,
      user_id: d.userId,
      username: name.get(d.userId) ?? null,
      amount: d.amountPaise / 100,
      method: d.method ?? 'payu',
      reference: d.payuPaymentId ?? d.txnid,
      status: d.status,
      needs_review: !!d.needsReview,
      created_at: d.createdAt,
    })),

    total,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
  });
});

export default router;
