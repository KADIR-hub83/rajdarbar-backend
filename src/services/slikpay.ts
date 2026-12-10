import crypto from 'crypto';

export type SendResult = { result: 'accepted' | 'failed' | 'unknown'; ref?: string; error?: string };

// TODO: signature SlikPay docs ke hisaab se
const sign = (body: string) =>
  crypto.createHmac('sha256', process.env.SLIKPAY_SECRET ?? '').update(body).digest('hex');

export async function sendPayout(p: {
  orderId: string; amount: number; name: string;
  account?: string | null; ifsc?: string | null; upi?: string | null;
}): Promise<SendResult> {
  if (process.env.SLIKPAY_ENABLED !== 'true') return { result: 'failed', error: 'SlikPay not configured' };
  try {
    // TODO: field names aur headers docs se
    const body = JSON.stringify({ merchantId: process.env.SLIKPAY_MERCHANT_ID, ...p });
    const res = await fetch(process.env.SLIKPAY_PAYOUT_URL!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': sign(body) },
      body,
      signal: AbortSignal.timeout(20000),
    });
    const j: any = await res.json();
    // TODO: docs ke exact success / failure codes
    if (j.status === 'ACCEPTED') return { result: 'accepted', ref: j.transactionId };
    if (j.status === 'FAILED') return { result: 'failed', error: j.message };
    return { result: 'unknown', error: j.message };
  } catch (e: any) {
    return { result: 'unknown', error: e.message }; // paisa gaya ya nahi, pata nahi
  }
}

// TODO: docs se verify logic aur field names. Tab tak sab callbacks reject honge.
export function parseCallback(_req: any): { orderId: string; success: boolean; utr?: string; error?: string } | null {
  return null;
}