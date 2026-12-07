import { Router } from 'express';
import express from 'express';
import crypto from 'node:crypto';
import { collection, nextId } from '../db/mongo.js';
import { requireUser } from '../middleware/auth.js';
import { HttpError } from '../lib/errors.js';
import {
  createPayUCheckout,
  verifyPayUResponseHash,
  verifyPayUTransaction,
} from '../services/payu.js';
import { creditWallet } from '../services/wallet.js';

const router = Router();

// Limits paise me. App ke MIN_AMOUNT / MAX_AMOUNT se match rakhna.
const MIN_PAISE = 10 * 100;
const MAX_PAISE = 50_000 * 100;
const PRODUCT_INFO = 'Wallet deposit';

const toPaise = (amount: unknown) => {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : -1;
};

const escapeHtml = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]!);

const publicApiUrl = () => (process.env.PUBLIC_API_BASE_URL || '').replace(/\/$/, '');

/** PayU browser me wapas aata hai, isliye JSON nahi, chhota HTML page dikhate hain. */
const resultPage = (res: any, code: number, title: string, message: string) =>
  res.status(code).type('html').send(`<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:-apple-system,Arial,sans-serif;background:#f5f6fa;color:#202124}
.c{max-width:420px;width:100%;background:#fff;border-radius:18px;padding:32px 24px;text-align:center;box-shadow:0 8px 35px rgba(0,0,0,.08)}
p{color:#666;line-height:1.6}</style></head>
<body><div class="c"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p>
<p>You can close this window and return to the app.</p></div></body></html>`);

// ---------------------------------------------------------------------------
// PayU callback (public). Success aur failure dono isi par aate hain.
// PayU form-urlencoded POST bhejta hai, isliye urlencoded parser yahin lagaya hai.
// ---------------------------------------------------------------------------
router.post(
  '/payu/return',
  express.urlencoded({ extended: false, limit: '100kb' }),
  async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (!verifyPayUResponseHash(body)) {
      return resultPage(res, 400, 'Invalid response', 'Payment response could not be verified.');
    }

    const txnid = String(body.txnid || '');
    const deposit: any = await collection('deposits').findOne({ txnid });

    if (!deposit) {
      return resultPage(res, 404, 'Not found', 'Payment transaction not found.');
    }

    if (deposit.status === 'success') {
      return resultPage(res, 200, 'Payment successful', 'Your wallet has been credited.');
    }

    if (
      toPaise(body.amount) !== deposit.amountPaise ||
      String(body.productinfo || '') !== deposit.productInfo
    ) {
      return resultPage(res, 400, 'Payment mismatch', 'Payment details do not match.');
    }

    if (String(body.status || '').toLowerCase() !== 'success') {
      await collection('deposits').updateOne(
        { txnid, status: 'pending' },
        { $set: { status: 'failed', payuStatus: String(body.status || 'failed'), updatedAt: new Date() } },
      );
      return resultPage(res, 200, 'Payment failed', 'Your payment was not completed. No money was added.');
    }

    // Browser callback par bharosa nahi: PayU server se dobara verify karo.
    const verification = await verifyPayUTransaction(txnid);

    if (
      !verification.verified ||
      verification.txnid !== txnid ||
      toPaise(verification.amount) !== deposit.amountPaise
    ) {
      return resultPage(res, 400, 'Verification failed', 'Payment could not be verified with PayU. If money was debited, it will be reviewed.');
    }

    const now = new Date();

    // Sirf ek request pending -> success la sakti hai, wahi wallet credit karegi.
    const claim = await collection('deposits').updateOne(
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

    if (claim.modifiedCount === 1) {
      try {
        await creditWallet(deposit.userId, deposit.creditPaise ?? deposit.amountPaise, {
          refType: 'deposit',
          refId: deposit.id,
          note: `PayU ${verification.mihpayid ?? txnid}`,
        });
      } catch (e) {
        // Credit fail hua: wapas pending karo taaki retry ho sake.
        await collection('deposits').updateOne(
          { txnid },
          { $set: { status: 'pending', updatedAt: new Date() } },
        );
        console.error('[Deposit] wallet credit failed', txnid, e);
        return resultPage(res, 500, 'Please wait', 'We could not update your wallet yet. It will be retried.');
      }
    }

    return resultPage(res, 200, 'Payment successful', 'Your wallet has been credited.');
  },
);

// ---------------------------------------------------------------------------
// App is URL ko browser me kholta hai; backend stored PayU form submit karta hai.
// ---------------------------------------------------------------------------
router.get('/checkout/:txnid', async (req, res) => {
  try {
    const txnid = String(req.params.txnid || '');
    const deposit: any = await collection('deposits').findOne({ txnid });

    if (!deposit || deposit.status !== 'pending' || !deposit.checkoutFields) {
      return res.status(404).send('Checkout session not found or expired.');
    }

    const mode = process.env.PAYU_ENV?.trim() || 'test';
    if (mode !== 'test' && mode !== 'production') {
      return res.status(500).send('Invalid PayU environment configuration.');
    }

    const expectedPaymentUrl =
      mode === 'production' ? 'https://secure.payu.in/_payment' : 'https://test.payu.in/_payment';

    if (deposit.paymentUrl !== expectedPaymentUrl) {
      console.error('[PayU] Payment URL does not match configured environment');
      return res.status(500).send('Payment configuration mismatch. Please contact support.');
    }

    const fields = deposit.checkoutFields as Record<string, string>;
    const required = ['key', 'txnid', 'amount', 'productinfo', 'firstname', 'email', 'phone', 'surl', 'furl', 'hash'];
    for (const f of required) {
      if (!fields[f]) {
        console.error(`[PayU] Missing checkout field: ${f}`);
        return res.status(500).send('Payment details are incomplete. Please try again.');
      }
    }
    if (fields.txnid !== txnid) return res.status(400).send('Invalid payment transaction.');

    const inputs = Object.entries(fields)
      .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
      .join('\n');

    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action https://test.payu.in https://secure.payu.in; base-uri 'none'; frame-ancestors 'none'",
    });

    return res.status(200).type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Secure Payment | RajDarbar</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:-apple-system,Arial,sans-serif;background:#f5f6fa;color:#202124}
.card{width:100%;max-width:420px;padding:32px 24px;text-align:center;background:#fff;border-radius:18px;box-shadow:0 8px 35px rgba(0,0,0,.08)}
p{color:#666;line-height:1.6}button{width:100%;margin-top:20px;padding:16px;border:0;border-radius:10px;background:#1769e0;color:#fff;font-size:16px;font-weight:600;cursor:pointer}</style></head>
<body onload="go()"><div class="card"><h2>Secure Payment</h2>
<p id="m">Connecting to PayU secure checkout...</p>
<form id="f" method="POST" action="${expectedPaymentUrl}" accept-charset="UTF-8">${inputs}
<button type="submit">Continue to PayU Payment</button></form>
<p style="font-size:12px">Your payment is processed securely by PayU.</p></div>
<script>function go(){var f=document.getElementById('f'),m=document.getElementById('m');
setTimeout(function(){try{m.textContent='Redirecting to PayU...';f.submit();}catch(e){m.textContent='Tap Continue to proceed.';}},500);}</script>
</body></html>`);
  } catch (error) {
    console.error('[Deposit Checkout Page Error]', error);
    return res.status(500).send('Unable to open payment checkout. Please try again.');
  }
});

// ---------------------------------------------------------------------------
// Checkout banao: body { amount } rupees me.
// ---------------------------------------------------------------------------


router.get('/packages', async (_req, res) => {
  const packages = await collection('fund_packages')
    .find({ isActive: true, deletedAt: null })
    .sort({ sortOrder: 1, createdAt: -1 })
    .toArray();

  return res.json({
    items: packages.map((p: any) => ({
      id: p.id,
      name: p.name,
      paymentAmount: p.paymentPaise / 100,
      creditAmount: p.creditPaise / 100,
      description: p.description || '',
    })),
  });
});




router.post('/checkout', requireUser, async (req, res) => {
  const packageId = Number(req.body?.packageId);

  if (!Number.isSafeInteger(packageId) || packageId < 1) {
    throw new HttpError(400, 'INVALID_PACKAGE', 'Select a valid fund package');
  }

  const fundPackage: any = await collection('fund_packages').findOne({
    id: packageId,
    isActive: true,
    deletedAt: null,
  });

  if (!fundPackage) {
    throw new HttpError(400, 'PACKAGE_UNAVAILABLE', 'This fund package is unavailable');
  }

  const amountPaise = Number(fundPackage.paymentPaise);
  const creditPaise = Number(fundPackage.creditPaise);
  const productInfo = `Fund package: ${fundPackage.name}`;

  const user: any = await collection('users').findOne({
    id: req.user!.id,
    deletedAt: null,
  });
  if (!user) throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');

  const email = String(user.email || '').trim();
  const phone = String(user.mobile || '').trim();
  const firstname = String(user.fullName || user.full_name || user.username || 'Customer')
    .trim().slice(0, 60);

  if (!email || !phone) {
    throw new HttpError(400, 'CONTACT_REQUIRED', 'Add your email address and mobile number before payment');
  }

  const baseUrl = publicApiUrl();
  if (!baseUrl) throw new Error('PUBLIC_API_BASE_URL is not configured');

  const returnUrl = `${baseUrl}/api/v1/deposits/payu/return`;
  const txnid = `DP${Date.now()}${crypto.randomBytes(4).toString('hex')}`;

  const checkout = createPayUCheckout({
    txnid,
    amount: amountPaise / 100,
    productinfo: productInfo,
    firstname,
    email,
    phone,
    surl: returnUrl,
    furl: returnUrl,
    udf1: String(req.user!.id),
    udf2: 'deposit',
  });

  const now = new Date();

  const depositId = await nextId('deposits');

  await collection('deposits').insertOne({
    id: depositId,
    txnid,
    userId: req.user!.id,
    packageId: fundPackage.id,
    packageName: fundPackage.name,
    amountPaise,
    creditPaise,
    productInfo,
    status: 'pending',
    method: 'payu',
    paymentUrl: checkout.paymentUrl,
    checkoutFields: checkout.fields,
    createdAt: now,
    updatedAt: now,
  });

  return res.status(201).json({
    ok: true,
    txnid,
    checkoutUrl: `${baseUrl}/api/v1/deposits/checkout/${encodeURIComponent(txnid)}`,
    amount: amountPaise / 100,
    creditAmount: creditPaise / 100,
    status: 'pending',
  });
});


// Payment status (browser band hone ke baad app yahan se check karta hai).
router.get('/payment/:txnid', requireUser, async (req, res) => {
  const d: any = await collection('deposits').findOne({
    txnid: String(req.params.txnid),
    userId: req.user!.id,
  });
  if (!d) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');

  return res.json({
    txnid: d.txnid,
    status: d.status,
    amount: d.amountPaise / 100,
    createdAt: d.createdAt,
    verifiedAt: d.verifiedAt || null,
  });
});

// User ki deposit history.
router.get('/me', requireUser, async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize) || 20));
  const filter = { userId: req.user!.id };

  const [rows, total] = await Promise.all([
    collection('deposits')
      .find(filter)
      .sort({ id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray(),
    collection('deposits').countDocuments(filter),
  ]);

  return res.json({
    items: rows.map((d: any) => ({
      id: d.id,
      txnid: d.txnid,
      amount: d.amountPaise / 100,
      status: d.status,
      createdAt: d.createdAt,
    })),
    total,
    page,
    pageSize,
  });
});

export default router;