import { collection } from '../db/mongo.js';
import { decrypt } from '../lib/payoutSecure.js';
import { CFG, PayoutError } from './payout.js';
import { parseCallback, sendPayout } from './slikpay.js';

const W = () => collection<any>('withdrawals');
const S = () => collection<any>('payout_settings');

export async function getAmounts() {
  const d: any = await S().findOne({ key: 'withdraw_amounts' });
  return { amounts: (d?.amounts ?? []) as number[] };
}

export async function setAmounts(body: any) {
  const list: number[] = Array.isArray(body?.amounts) ? body.amounts.map(Number) : [];
  const amounts = [...new Set(list)].sort((a, b) => a - b);
  if (amounts.length > 12 || amounts.some((n) => !Number.isInteger(n) || n <= 0 || n > CFG.max)) {
    throw new PayoutError(400, `Maximum 12 amounts, har ek 1 se ${CFG.max} ke beech`);
  }
  await S().updateOne({ key: 'withdraw_amounts' }, { $set: { amounts } }, { upsert: true });
  return { amounts };
}

export async function adminApprove(adminId: number | string, rawId: unknown) {
  const id = Number(rawId);
  const now = new Date();
  // atomic lock: double click se double payment nahi hoga
  const w: any = await W().findOneAndUpdate(
    { id, $or: [{ status: 'pending' }, { status: 'approved', gatewayStatus: 'failed' }] },
    { $set: { status: 'approved', gatewayStatus: 'sending', gatewayError: null, processedBy: adminId, processedAt: now, updatedAt: now } },
    { returnDocument: 'after' },
  );
  if (!w) throw new PayoutError(409, 'Ye request already process ho rahi hai ya ho chuki hai');

  let r;
  try {
    const m: any = await collection<any>('payment_methods').findOne({ id: w.methodId });
    r = await sendPayout({
      orderId: `WD${id}`, amount: w.amount, name: m.holderName,
      account: m.accountEnc ? decrypt(m.accountEnc) : null, ifsc: m.ifsc, upi: m.upiId,
    });
  } catch (e: any) {
    r = { result: 'failed' as const, error: e.message }; // send se pehle error
  }
  const gatewayStatus = r.result === 'accepted' ? 'sent' : r.result;
  await W().updateOne(
    { id, status: 'approved', gatewayStatus: 'sending' },
    { $set: { gatewayStatus, gatewayRef: r.ref ?? null, gatewayError: r.error ?? null } },
  );
  return { ok: true, gateway_status: gatewayStatus };
}

export async function adminMarkPaid(adminId: number | string, rawId: unknown, body: any) {
  const utr = String(body?.utr ?? '').trim();
  if (utr.length < 6 || utr.length > 40) throw new PayoutError(400, 'UTR daalein (6–40 chars)');
  const now = new Date();
  const r = await W().findOneAndUpdate(
    { id: Number(rawId), status: 'approved', gatewayStatus: { $ne: 'sending' } },
    { $set: { status: 'paid', utr, paidAt: now, processedBy: adminId, updatedAt: now } },
  );
  if (!r) throw new PayoutError(409, 'Pehle approve karein');
  return { ok: true };
}

/** Sirf SlikPay dashboard me FAILED confirm karne ke baad. */
export async function adminMarkFailed(rawId: unknown) {
  const r = await W().findOneAndUpdate(
    { id: Number(rawId), status: 'approved', $or: [
      { gatewayStatus: { $in: ['sent', 'unknown'] } },
      { gatewayStatus: 'sending', updatedAt: { $lt: new Date(Date.now() - 120000) } },
    ] },
    { $set: { gatewayStatus: 'failed', updatedAt: new Date() } },
  );
  if (!r) throw new PayoutError(409, 'Abhi failed mark nahi kar sakte');
  return { ok: true };
}

export async function slikpayCallback(req: any) {
  const c = parseCallback(req);
  if (!c) throw new PayoutError(401, 'Invalid signature');
  const filter = { id: Number(c.orderId.replace('WD', '')), status: 'approved' };
  const set = c.success
    ? { status: 'paid', utr: c.utr, paidAt: new Date(), updatedAt: new Date() }
    : { gatewayStatus: 'failed', gatewayError: c.error ?? 'Failed', updatedAt: new Date() };
  const r = await W().findOneAndUpdate(filter, { $set: set });
  if (!r) console.warn('[SLIKPAY] callback ignored, check manually:', c.orderId);
  return { ok: true };
}