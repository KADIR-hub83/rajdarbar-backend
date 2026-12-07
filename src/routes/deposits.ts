import express, { Router } from 'express';
import crypto from 'node:crypto';
import { collection, nextId, withMongoTransaction } from '../db/mongo.js';
import { requireUser } from '../middleware/auth.js';
import { HttpError } from '../lib/errors.js';
import {
  createPayUCheckout,
  verifyPayUResponseHash,
  verifyPayUTransaction,
} from '../services/payu.js';
import { creditWallet } from '../services/wallet.js';

const router = Router();

/* =========================================================
   CONFIG
========================================================= */

const CHECKOUT_VALID_MS = 30 * 60 * 1000;            // checkout link 30 min tak valid
const RECONCILE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000; // pending deposits 3 din tak re-check
const LATE_SUCCESS_WINDOW_MS = 2 * 60 * 60 * 1000;   // failed bhi 2 ghante tak dobara check
const MAX_PENDING_PER_USER = 5;                      // 10 min me max itne pending checkouts
const PENDING_COUNT_WINDOW_MS = 10 * 60 * 1000;

type DepositStatus = 'pending' | 'success' | 'failed';
type ResultKind = 'success' | 'failed' | 'pending' | 'error';

const deposits = () => collection<any>('deposits');

/* =========================================================
   HELPERS
========================================================= */

const toPaise = (amount: unknown) => {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : -1;
};

const escapeHtml = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]!);

const publicApiUrl = () => (process.env.PUBLIC_API_BASE_URL || '').replace(/\/$/, '');

/** PayU productinfo me special characters se bacho (hash/callback mismatch ki common wajah). */
const safeProductInfo = (name: unknown) =>
  `Fund package ${String(name ?? '').replace(/[^A-Za-z0-9 _-]/g, ' ').replace(/\s+/g, ' ').trim()}`
    .trim()
    .slice(0, 100);

/** User ne PayU ko jo amount diya (paise). checkoutFields sach hai, na mile to amountPaise. */
const paidPaiseOf = (d: any): number => {
  const fromFields = toPaise(d?.checkoutFields?.amount);
  return fromFields > 0 ? fromFields : Number(d?.amountPaise);
};

/** Wallet me kitna credit hoga (paise). Purane deposits ke liye amountPaise fallback. */
const creditPaiseOf = (d: any): number => {
  const c = Number(d?.creditPaise);
  return Number.isSafeInteger(c) && c > 0 ? c : Number(d?.amountPaise);
};

/** App ka deep link (sirf custom scheme, kabhi http/https nahi) taaki open-redirect na ho. */
const isSafeAppReturnUrl = (u: unknown): u is string =>
  typeof u === 'string' &&
  u.length <= 200 &&
  /^(?!https?:)[a-z][a-z0-9+.-]*:\/\/[a-z0-9.:\/_-]*payment-result$/i.test(u);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error('PayU verify timeout')), ms)),
  ]);

/** PayU browser me wapas aata hai: animated result page + app me auto-return (deep link). */
const resultPage = (
  res: any,
  code: number,
  title: string,
  message: string,
  opts: { kind?: ResultKind; deepLink?: string | null; txnid?: string } = {},
) => {
  const kind: ResultKind = opts.kind ?? 'error';
  const color =
    kind === 'success' ? '#267447' : kind === 'failed' ? '#B64237' : kind === 'pending' ? '#B58A43' : '#6B6B6B';
  const icon = kind === 'success' ? '&#10003;' : kind === 'failed' ? '&#10005;' : kind === 'pending' ? '&#8230;' : '!';

  let link = '';
  if (opts.deepLink && isSafeAppReturnUrl(opts.deepLink)) {
    const sep = opts.deepLink.includes('?') ? '&' : '?';
    link = `${opts.deepLink}${sep}status=${kind}&txnid=${encodeURIComponent(opts.txnid ?? '')}`;
  }

  return res
    .status(code)
    .set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
    .type('html')
    .send(`<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:-apple-system,Arial,sans-serif;background:#f5f6fa;color:#202124}
.c{max-width:420px;width:100%;background:#fff;border-radius:22px;padding:36px 24px;text-align:center;box-shadow:0 8px 35px rgba(0,0,0,.08)}
.ic{position:relative;width:84px;height:84px;border-radius:50%;margin:0 auto 20px;display:flex;align-items:center;justify-content:center;font-size:44px;font-weight:700;color:#fff;background:${color};animation:pop .45s cubic-bezier(.2,1.4,.4,1) both}
.ic:after{content:"";position:absolute;inset:0;border-radius:50%;border:3px solid ${color};animation:ring 1s ease-out .2s both}
@keyframes pop{from{transform:scale(0)}to{transform:scale(1)}}
@keyframes ring{from{transform:scale(1);opacity:.6}to{transform:scale(1.9);opacity:0}}
h2{margin:0 0 8px}p{color:#666;line-height:1.6;margin:6px 0}
.btn{display:block;margin-top:22px;padding:14px;border-radius:12px;background:${color};color:#fff;text-decoration:none;font-weight:700}
</style></head>
<body><div class="c"><div class="ic">${icon}</div>
<h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p>
${link
  ? `<p style="font-size:13px">Returning to the app&hellip;</p><a class="btn" href="${escapeHtml(link)}">Return to app</a>
<script>setTimeout(function(){location.href=${JSON.stringify(link)};},1200);</script>`
  : '<p style="font-size:13px">You can close this window and return to the app.</p>'}
</div></body></html>`);
};

/* =========================================================
   SETTLE: PayU se verify -> (status + ledger + balance) ek transaction me
   Callback, webhook, status-check aur reconciler sab yahi use karte hain.
========================================================= */

export async function settleDeposit(deposit: any): Promise<DepositStatus> {
  if (deposit.status === 'success') return 'success';

  const txnid = String(deposit.txnid);
  const now = new Date();
  await deposits().updateOne({ txnid }, { $set: { lastCheckedAt: now } });

  let v: any;
  try {
    v = await withTimeout(verifyPayUTransaction(txnid), 12_000);
  } catch (e) {
    console.error('[Deposit] PayU verify request failed', txnid, e);
    return deposit.status;
  }

  console.info('[Deposit] PayU verify', {
    txnid, verified: v?.verified, status: v?.status, amount: v?.amount, mihpayid: v?.mihpayid,
  });

  if (!v?.verified) {
    if (
      deposit.status === 'pending' &&
      now.getTime() - new Date(deposit.createdAt).getTime() > RECONCILE_WINDOW_MS
    ) {
      await deposits().updateOne(
        { txnid, status: 'pending' },
        { $set: { status: 'failed', failReason: 'expired', updatedAt: now } },
      );
      return 'failed';
    }
    return deposit.status;
  }

  // PayU verify API kabhi amount nahi bhejta (null/amt field). Us case me txnid kaafi hai,
  // kyunki checkout amount PayU hash se signed hai aur user badal nahi sakta.
  // Amount mile to strict check hi chalta hai.
  const rawAmt = v.amount ?? v.amt ?? v.transaction_amount;
  const amountKnown = rawAmt !== null && rawAmt !== undefined && rawAmt !== '';
  if (v.txnid !== txnid || (amountKnown && toPaise(rawAmt) !== paidPaiseOf(deposit))) {
    console.error('[Deposit] verified payment does not match deposit', {
      txnid, verifiedTxn: v.txnid, verifiedAmount: v.amount, expectedPaise: paidPaiseOf(deposit),
    });
    await deposits().updateOne({ txnid }, { $set: { needsReview: true, updatedAt: now } });
    return deposit.status;
  }

  try {
    await withMongoTransaction(async (session) => {
      const claim = await deposits().updateOne(
        { txnid, status: { $in: ['pending', 'failed'] } },
        {
          $set: {
            status: 'success',
            payuStatus: v.status,
            payuPaymentId: v.mihpayid,
            verifiedAt: now,
            creditedAt: now,
            needsReview: false,
            updatedAt: now,
          },
          $unset: { failReason: '' },
        },
        { session },
      );
      if (claim.modifiedCount !== 1) return; // kisi aur request ne already kar diya

      await creditWallet(
        deposit.userId,
        creditPaiseOf(deposit),
        { refType: 'deposit', refId: deposit.id, note: `PayU ${v.mihpayid ?? txnid}` },
        session,
      );
    });
  } catch (e) {
    console.error('[Deposit] settle transaction failed', txnid, e);
    return deposit.status; // transaction rollback: kuch half-credit nahi hua
  }

  const fresh = await deposits().findOne({ txnid }, { projection: { status: 1 } });
  return (fresh?.status ?? 'pending') as DepositStatus;
}

/* =========================================================
   RECONCILER: atke hue deposits ko PayU se dobara check
========================================================= */

const gapFor = (status: string, ageMs: number) =>
  status === 'failed'
    ? 5 * 60_000
    : ageMs < 10 * 60_000
      ? 20_000
      : ageMs < 2 * 3_600_000
        ? 5 * 60_000
        : 3_600_000;

export async function reconcileDeposits(userId?: number, limit = 20) {
  const now = Date.now();

  const rows = await deposits()
    .find({
      ...(userId ? { userId } : {}),
      $or: [
        { status: 'pending', createdAt: { $gt: new Date(now - RECONCILE_WINDOW_MS) } },
        { status: 'failed', createdAt: { $gt: new Date(now - LATE_SUCCESS_WINDOW_MS) } },
      ],
    })
    .sort({ id: -1 })
    .limit(200)
    .toArray();

  const due = rows
    .filter((d) => {
      const age = now - new Date(d.createdAt).getTime();
      if (age < 8_000) return false;
      return !d.lastCheckedAt || now - new Date(d.lastCheckedAt).getTime() >= gapFor(d.status, age);
    })
    .slice(0, limit);

  for (const d of due) {
    try {
      await settleDeposit(d);
    } catch (e) {
      console.error('[Deposit] reconcile failed', d.txnid, e);
    }
  }
  return due.length;
}

let reconcileTimer: NodeJS.Timeout | null = null;
let reconcileBusy = false;

/** server.ts me connectMongo() ke baad ek baar call karein. */
export function startDepositReconciler() {
  if (reconcileTimer) return;
  reconcileTimer = setInterval(async () => {
    if (reconcileBusy) return;
    reconcileBusy = true;
    try {
      await reconcileDeposits(undefined, 20);
    } catch (e) {
      console.error('[Deposit] reconciler error', e);
    } finally {
      reconcileBusy = false;
    }
  }, 20_000);
}

/* =========================================================
   PAYU CALLBACK (browser) + WEBHOOK (server-to-server)
   PayU form-urlencoded POST bhejta hai, isliye urlencoded parser yahin hai.
========================================================= */

router.post(
  '/payu/return',
  express.urlencoded({ extended: false, limit: '100kb' }),
  async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;

      if (!verifyPayUResponseHash(body)) {
        console.error('[Deposit] callback hash invalid', body.txnid);
        return resultPage(res, 400, 'Invalid response', 'Payment response could not be verified.', { kind: 'error' });
      }

      const txnid = String(body.txnid || '');
      const deposit: any = await deposits().findOne({ txnid });
      if (!deposit) {
        return resultPage(res, 404, 'Not found', 'Payment transaction not found.', { kind: 'error' });
      }

      const page = (code: number, kind: ResultKind, title: string, msg: string) =>
        resultPage(res, code, title, msg, { kind, deepLink: deposit.appReturnUrl ?? null, txnid });

      if (deposit.status === 'success') {
        return page(200, 'success', 'Payment successful', 'Your wallet has been credited.');
      }

      if (toPaise(body.amount) !== paidPaiseOf(deposit)) {
        console.error('[Deposit] callback amount mismatch', {
          txnid, callbackAmount: body.amount, expectedPaise: paidPaiseOf(deposit),
        });
        await deposits().updateOne({ txnid }, { $set: { needsReview: true, updatedAt: new Date() } });
        return page(200, 'pending', 'Payment under review', 'If money was debited, your wallet will be updated shortly.');
      }

      if (String(body.status || '').toLowerCase() !== 'success') {
        await deposits().updateOne(
          { txnid, status: 'pending' },
          { $set: { status: 'failed', payuStatus: String(body.status || 'failed'), updatedAt: new Date() } },
        );
        return page(200, 'failed', 'Payment failed', 'Your payment was not completed. No money was added.');
      }

      // Jaldi jawab: 2 koshish. Baaki reconciler/webhook sambhal lenge.
      let status = await settleDeposit(deposit);
      if (status !== 'success') {
        await sleep(2000);
        const fresh = await deposits().findOne({ txnid });
        if (fresh) status = await settleDeposit(fresh);
      }

      if (status === 'success') {
        return page(200, 'success', 'Payment successful', 'Your wallet has been credited.');
      }
      return page(200, 'pending', 'Confirming payment', 'Your payment is being confirmed. Your wallet will update automatically.');
    } catch (e) {
      console.error('[Deposit] callback error', e);
      return resultPage(res, 500, 'Please wait', 'If money was debited, your wallet will be updated automatically.', { kind: 'pending' });
    }
  },
);

// PayU dashboard me webhook URL: https://<aapka-domain>/api/v1/deposits/payu/webhook
router.post(
  '/payu/webhook',
  express.urlencoded({ extended: false, limit: '100kb' }),
  async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!verifyPayUResponseHash(body)) return res.status(400).send('invalid');

      const deposit = await deposits().findOne({ txnid: String(body.txnid || '') });
      if (deposit) await settleDeposit(deposit); // settle khud PayU se dobara verify karta hai
      return res.status(200).send('OK');
    } catch (e) {
      console.error('[Deposit] webhook error', e);
      return res.status(500).send('error');
    }
  },
);

/* =========================================================
   CHECKOUT PAGE: app is URL ko browser me kholta hai
========================================================= */

router.get('/checkout/:txnid', async (req, res) => {
  try {
    const txnid = String(req.params.txnid || '');
    const deposit: any = await deposits().findOne({ txnid });

    if (!deposit || deposit.status !== 'pending' || !deposit.checkoutFields) {
      return res.status(404).send('Checkout session not found or expired.');
    }

    if (Date.now() - new Date(deposit.createdAt).getTime() > CHECKOUT_VALID_MS) {
      return res.status(410).send('Checkout session expired. Please start again from the app.');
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
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action https:; base-uri 'none'; frame-ancestors 'none'",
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

/* =========================================================
   FUND PACKAGES (app ke liye)
========================================================= */

router.get('/packages', requireUser, async (_req, res) => {
  const packages = await collection('fund_packages')
    .find({ isActive: true, deletedAt: null })
    .sort({ sortOrder: 1, createdAt: -1 })
    .toArray();

  res.set('Cache-Control', 'no-store');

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

/* =========================================================
   CREATE CHECKOUT: body { packageId }
========================================================= */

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

  if (
    !Number.isSafeInteger(amountPaise) || amountPaise < 100 ||
    !Number.isSafeInteger(creditPaise) || creditPaise < 1
  ) {
    throw new HttpError(400, 'INVALID_PACKAGE', 'Fund package configuration is invalid');
  }

  const user: any = await collection('users').findOne({ id: req.user!.id, deletedAt: null });
  if (!user) throw new HttpError(404, 'USER_NOT_FOUND', 'User not found');

  const email = String(user.email || '').trim();
  const phone = String(user.mobile || '').trim();
  const firstname = String(user.fullName || user.full_name || user.username || 'Customer')
    .trim()
    .slice(0, 60);

  if (!email || !phone) {
    throw new HttpError(400, 'CONTACT_REQUIRED', 'Add your email address and mobile number before payment');
  }

  // Spam/abuse se bachne ke liye: thode samay me bahut saare pending checkouts nahi.
  const recentPending = await deposits().countDocuments({
    userId: req.user!.id,
    status: 'pending',
    createdAt: { $gt: new Date(Date.now() - PENDING_COUNT_WINDOW_MS) },
  });
  if (recentPending >= MAX_PENDING_PER_USER) {
    throw new HttpError(429, 'TOO_MANY_PENDING', 'Too many pending payments. Please wait a few minutes and try again.');
  }

  const baseUrl = publicApiUrl();
  if (!baseUrl) throw new Error('PUBLIC_API_BASE_URL is not configured');

  const returnUrl = `${baseUrl}/api/v1/deposits/payu/return`;
  const txnid = `DP${Date.now()}${crypto.randomBytes(4).toString('hex')}`;
  const productInfo = safeProductInfo(fundPackage.name);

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

  const appReturnUrl = isSafeAppReturnUrl(req.body?.appReturnUrl) ? req.body.appReturnUrl : null;

  const now = new Date();

  await deposits().insertOne({
    id: await nextId('deposits'),
    txnid,
    userId: req.user!.id,
    packageId: fundPackage.id,
    packageName: fundPackage.name,
    amountPaise,
    creditPaise,
    productInfo,
    status: 'pending',
    method: 'payu',
    appReturnUrl,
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

/* =========================================================
   PAYMENT STATUS (browser band hone ke baad app yahan se check karta hai)
   App har ~1.5s poll karta hai, isliye PayU par 3s throttle.
========================================================= */

router.get('/payment/:txnid', requireUser, async (req, res) => {
  let d: any = await deposits().findOne({
    txnid: String(req.params.txnid),
    userId: req.user!.id,
  });
  if (!d) throw new HttpError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');

  const stale = !d.lastCheckedAt || Date.now() - new Date(d.lastCheckedAt).getTime() > 3000;
  if (d.status !== 'success' && stale) {
    try {
      await settleDeposit(d);
      d = (await deposits().findOne({ txnid: d.txnid })) ?? d;
    } catch (e) {
      console.error('[Deposit] settle on status check failed', e);
    }
  }

  res.set('Cache-Control', 'no-store');

  return res.json({
    txnid: d.txnid,
    status: d.status,
    amount: paidPaiseOf(d) / 100,
    creditAmount: creditPaiseOf(d) / 100,
    createdAt: d.createdAt,
    verifiedAt: d.verifiedAt || null,
  });
});

/* =========================================================
   DEPOSIT HISTORY
   Page 1 khulte hi atke hue deposits auto-settle ho jaate hain.
========================================================= */

router.get('/me', requireUser, async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize) || 20));
  const filter = { userId: req.user!.id };

  if (page === 1) await reconcileDeposits(req.user!.id, 5);

  const [rows, total] = await Promise.all([
    deposits()
      .find(filter, { projection: { checkoutFields: 0 } })
      .sort({ id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray(),
    deposits().countDocuments(filter),
  ]);

  res.set('Cache-Control', 'no-store');

  return res.json({
    items: rows.map((d: any) => ({
      id: d.id,
      txnid: d.txnid,
      packageName: d.packageName ?? null,
      amount: paidPaiseOf({ ...d, checkoutFields: undefined }) / 100,
      creditAmount: creditPaiseOf(d) / 100,
      status: d.status,
      createdAt: d.createdAt,
    })),
    total,
    page,
    pageSize,
  });
});

export default router;