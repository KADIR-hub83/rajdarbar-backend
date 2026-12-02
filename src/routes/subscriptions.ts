
import { Router } from 'express';
import crypto from 'node:crypto';
import { collection, nextId } from '../db/mongo.js';
import { requireUser } from '../middleware/auth.js';
import { HttpError } from '../lib/errors.js';
import {
  createPayUCheckout,
  verifyPayUResponseHash,
  verifyPayUTransaction,
} from '../services/payu.js';



export async function ensureDefaultSubscriptionPlans() {
  const defaults = [
    {
      name: 'Monthly',
      slug: 'monthly',
      description: '30-day subscription',
      pricePaise: 9900,
      durationDays: 30,
      sortOrder: 1,
      benefits: ['Ad-free experience', 'General app features'],
    },
    {
      name: '3 Months',
      slug: '3-months',
      description: '90-day subscription',
      pricePaise: 24900,
      durationDays: 90,
      sortOrder: 2,
      benefits: ['Ad-free experience', 'General app features'],
    },
    {
      name: 'Yearly',
      slug: 'yearly',
      description: '365-day subscription',
      pricePaise: 79900,
      durationDays: 365,
      sortOrder: 3,
      benefits: ['Ad-free experience', 'General app features'],
    },
  ];

  for (const item of defaults) {
    const exists = await collection('subscription_plans').findOne({
      slug: item.slug,
    });

    if (!exists) {
      await collection('subscription_plans').insertOne({
        id: await nextId('subscription_plans'),
        ...item,
        currency: 'INR',
        isActive: true,
        createdBy: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      });
    }
  }
}

const router = Router();

const toPaise = (amount: unknown) => {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : -1;
};

const escapeHtml = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]!);

const publicApiUrl = () =>
  (process.env.PUBLIC_API_BASE_URL || '').replace(/\/$/, '');

const payuReturnUrl = () => {
  const url = process.env.PAYU_SUCCESS_URL?.trim();
  if (!url) throw new Error('PAYU_SUCCESS_URL is not configured');
  return url;
};

const payuFailureUrl = () => {
  const url = process.env.PAYU_FAILURE_URL?.trim();
  if (!url) throw new Error('PAYU_FAILURE_URL is not configured');
  return url;
};

// Public callback: PayU posts the payment result here.
router.post('/payu/return', async (req, res) => {
  const body = req.body as Record<string, unknown>;

  if (!verifyPayUResponseHash(body)) {
    return res.status(400).json({
      ok: false,
      message: 'Invalid PayU response hash',
    });
  }

  const txnid = String(body.txnid || '');
  const payment = await collection('subscription_payments').findOne({
    txnid,
  });

  if (!payment) {
    return res.status(404).json({
      ok: false,
      message: 'Payment transaction not found',
    });
  }

  // Already processed callbacks must not grant another subscription.
  if (payment.status === 'success') {
    return res.json({ ok: true, status: 'success' });
  }

  const callbackAmount = toPaise(body.amount);

  if (
    callbackAmount !== payment.amountPaise ||
    String(body.productinfo || '') !== payment.productInfo
  ) {
    return res.status(400).json({
      ok: false,
      message: 'Payment details do not match',
    });
  }

  if (String(body.status || '').toLowerCase() !== 'success') {
    await collection('subscription_payments').updateOne(
      { txnid, status: 'pending' },
      {
        $set: {
          status: 'failed',
          payuStatus: String(body.status || 'failed'),
          updatedAt: new Date(),
        },
      },
    );

    return res.json({ ok: true, status: 'failed' });
  }

  // Never trust the browser callback alone.
  const verification = await verifyPayUTransaction(txnid);

 if (
  !verification.verified ||
  verification.txnid !== txnid ||
  toPaise(verification.amount) !== payment.amountPaise
) {
    return res.status(400).json({
      ok: false,
      message: 'PayU server-side payment verification failed',
    });
  }

  const now = new Date();

  const current = await collection('subscription_entitlements').findOne(
    {
      userId: payment.userId,
      expiresAt: { $gt: now },
    },
    { sort: { expiresAt: -1 } },
  );

  const startsAt =
    current && current.expiresAt > now ? current.expiresAt : now;

  const expiresAt = new Date(
    startsAt.getTime() + payment.durationDays * 24 * 60 * 60 * 1000,
  );

  // A unique paymentId index makes this grant idempotent.
  try {
    await collection('subscription_entitlements').insertOne({
      id: await nextId('subscription_entitlements'),
      paymentId: payment.id,
      userId: payment.userId,
      planId: payment.planId,
      planName: payment.planName,
      durationDays: payment.durationDays,
      amountPaise: payment.amountPaise,
      startsAt,
      expiresAt,
      benefitGroup: 'general_non_gambling',
      createdAt: now,
    });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
  }

  await collection('subscription_payments').updateOne(
    { txnid, status: 'pending' },
    {
      $set: {
        status: 'success',
        payuStatus: verification.status,
        payuPaymentId: verification.mihpayid,
        verifiedAt: now,
        updatedAt: now,
      },
    },
  );

  return res.json({
    ok: true,
    status: 'success',
    message: 'Payment verified. Subscription activated.',
  });
});

// The app opens this URL in the browser.
// The backend submits the stored PayU form; no PayU secret is sent to the app.

router.get('/checkout/:txnid', async (req, res) => {
  try {
    const txnid = String(req.params.txnid || '');

    const payment = await collection('subscription_payments').findOne({
      txnid,
    });

    if (
      !payment ||
      payment.status !== 'pending' ||
      !payment.checkoutFields
    ) {
      return res.status(404).send('Checkout session not found or expired.');
    }

    // Never accept an arbitrary payment destination from the database.
    const mode = process.env.PAYU_ENV?.trim() || 'test';

    if (mode !== 'test' && mode !== 'production') {
      return res.status(500).send('Invalid PayU environment configuration.');
    }

    const expectedPaymentUrl =
      mode === 'production'
        ? 'https://secure.payu.in/_payment'
        : 'https://test.payu.in/_payment';

    if (payment.paymentUrl !== expectedPaymentUrl) {
      console.error('[PayU] Payment URL does not match configured environment');

      return res.status(500).send(
        'Payment configuration mismatch. Please contact support.'
      );
    }

    const fields = payment.checkoutFields as Record<string, string>;

    const requiredFields = [
      'key',
      'txnid',
      'amount',
      'productinfo',
      'firstname',
      'email',
      'phone',
      'surl',
      'furl',
      'hash',
    ];

    for (const field of requiredFields) {
      if (!fields[field]) {
        console.error(`[PayU] Missing checkout field: ${field}`);

        return res.status(500).send(
          'Payment details are incomplete. Please try again.'
        );
      }
    }

    if (fields.txnid !== txnid) {
      return res.status(400).send('Invalid payment transaction.');
    }

    const inputs = Object.entries(fields)
      .map(([key, value]) => {
        return `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`;
      })
      .join('\n');

    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action https://test.payu.in https://secure.payu.in; base-uri 'none'; frame-ancestors 'none'",
    });

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Secure Payment | RajDarbar</title>

<style>
* { box-sizing: border-box; }

body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  font-family: -apple-system, BlinkMacSystemFont, Arial, sans-serif;
  background: #f5f6fa;
  color: #202124;
}

.card {
  width: 100%;
  max-width: 420px;
  padding: 32px 24px;
  text-align: center;
  background: #ffffff;
  border-radius: 18px;
  box-shadow: 0 8px 35px rgba(0,0,0,.08);
}

h2 { margin: 0 0 12px; }

p {
  color: #666;
  line-height: 1.6;
}

button {
  width: 100%;
  margin-top: 20px;
  padding: 16px;
  border: 0;
  border-radius: 10px;
  background: #1769e0;
  color: white;
  font-size: 16px;
  font-weight: 600;
  cursor: pointer;
}

.note {
  margin-top: 18px;
  font-size: 12px;
}
</style>
</head>

<body onload="startPayU()">

<div class="card">
  <h2>Secure Payment</h2>

  <p id="message">
    Connecting to PayU secure checkout...
  </p>

  <form
    id="payuForm"
    method="POST"
    action="${expectedPaymentUrl}"
    accept-charset="UTF-8"
  >
    ${inputs}

    <button type="submit" id="payButton">
      Continue to PayU Payment
    </button>
  </form>

  <p class="note">
    Your payment is processed securely by PayU.
  </p>
</div>

<script>
function startPayU() {
  const form = document.getElementById('payuForm');
  const message = document.getElementById('message');

  if (!form) {
    message.textContent = 'Unable to initialize payment.';
    return;
  }

  try {
    setTimeout(function () {
      try {
        message.textContent = 'Redirecting to PayU...';

        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else {
          form.submit();
        }
      } catch (error) {
        message.textContent =
          'Tap Continue to PayU Payment to proceed.';
      }
    }, 500);
  } catch (error) {
    message.textContent =
      'Tap Continue to PayU Payment to proceed.';
  }
}
</script>

</body>
</html>`;

    return res.status(200).type('html').send(html);

  } catch (error) {
    console.error('[PayU Checkout Page Error]', error);

    return res.status(500).send(
      'Unable to open payment checkout. Please try again.'
    );
  }
});


// Active plans visible to signed-in app users.
router.get('/plans', requireUser, async (_req, res) => {

    await ensureDefaultSubscriptionPlans();
    
  const plans = await collection('subscription_plans')
    .find({ isActive: true, deletedAt: null })
    .sort({ sortOrder: 1, durationDays: 1 })
    .toArray();

  return res.json({
    
    items: plans.map((plan: any) => ({
      id: plan.id,
      name: plan.name,
      description: plan.description,
      pricePaise: plan.pricePaise,
      currency: 'INR',
      durationDays: plan.durationDays,
      benefits: plan.benefits || [],
    })),
  });
});

// Current active entitlement.
router.get('/me', requireUser, async (req, res) => {
  const now = new Date();

  const entitlement = await collection('subscription_entitlements').findOne(
    {
      userId: req.user!.id,
      expiresAt: { $gt: now },
    },
    { sort: { expiresAt: -1 } },
  );

  return res.json({
    active: !!entitlement,
    subscription: entitlement
      ? {
          planName: entitlement.planName,
          startsAt: entitlement.startsAt,
          expiresAt: entitlement.expiresAt,
          benefitGroup: entitlement.benefitGroup,
        }
      : null,
  });
});

// Create one-time checkout.
router.post('/checkout', requireUser, async (req, res) => {
  const planId = Number(req.body?.planId);

  if (!Number.isSafeInteger(planId) || planId < 1) {
    throw new HttpError(400, 'INVALID_PLAN', 'Select a valid subscription plan');
  }

  const plan = await collection('subscription_plans').findOne({
    id: planId,
    isActive: true,
    deletedAt: null,
  });

  if (!plan) {
    throw new HttpError(404, 'PLAN_NOT_FOUND', 'This plan is unavailable');
  }

  const user = await collection('users').findOne({
    id: req.user!.id,
    deletedAt: null,
  });

  if (!user) {
    throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');
  }

  const email = String(user.email || '').trim();
  const phone = String(user.mobile || '').trim();
  const firstname = String(
    user.fullName || user.full_name || user.username || 'Customer',
  ).trim().slice(0, 60);

  if (!email || !phone) {
    throw new HttpError(
      400,
      'CONTACT_REQUIRED',
      'Add your email address and mobile number before payment',
    );
  }

  const baseUrl = publicApiUrl();

  if (!baseUrl) {
    throw new Error('PUBLIC_API_BASE_URL is not configured');
  }

  const txnid =
    `RD${Date.now()}${crypto.randomBytes(4).toString('hex')}`;

  const amount = Number(plan.pricePaise) / 100;

  if (
    !Number.isSafeInteger(Number(plan.durationDays)) ||
    Number(plan.durationDays) < 1 ||
    !Number.isSafeInteger(Number(plan.pricePaise)) ||
    Number(plan.pricePaise) < 100
  ) {
    throw new HttpError(400, 'INVALID_PLAN', 'Plan configuration is invalid');
  }

  const productInfo = `Subscription - ${String(plan.name).slice(0, 70)}`;
  const returnUrl = payuReturnUrl();
  const failureUrl = payuFailureUrl();

  const checkout = createPayUCheckout({
    txnid,
    amount,
    productinfo: productInfo,
    firstname,
    email,
    phone,
    surl: returnUrl,
    furl: failureUrl,
    udf1: String(req.user!.id),
    udf2: String(plan.id),
  });

  const paymentId = await nextId('subscription_payments');
  const now = new Date();

  await collection('subscription_payments').insertOne({
    id: paymentId,
    txnid,
    userId: req.user!.id,
    planId: plan.id,
    planName: plan.name,
    durationDays: plan.durationDays,
    amountPaise: plan.pricePaise,
    productInfo,
    status: 'pending',
    paymentProvider: 'payu',
    paymentUrl: checkout.paymentUrl,
    checkoutFields: checkout.fields,
    createdAt: now,
    updatedAt: now,
  });

  return res.status(201).json({
    ok: true,
    txnid,
    checkoutUrl: `${baseUrl}/api/v1/subscriptions/checkout/${encodeURIComponent(txnid)}`,
    amountPaise: plan.pricePaise,
    currency: 'INR',
    status: 'pending',
  });
});

// User can check payment status after returning from PayU.
router.get('/payment/:txnid', requireUser, async (req, res) => {
  const payment = await collection('subscription_payments').findOne({
    txnid: String(req.params.txnid),
    userId: req.user!.id,
  });

  if (!payment) {
    throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
  }

  return res.json({
    txnid: payment.txnid,
    status: payment.status,
    amountPaise: payment.amountPaise,
    planName: payment.planName,
    createdAt: payment.createdAt,
    verifiedAt: payment.verifiedAt || null,
  });
});

export default router;
