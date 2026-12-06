import { collection, nextId } from '../db/mongo.js';

/**
 * Wallet balance users document me paise (integer) me store hota hai.
 * Agar tumhare withdrawal/payout code me balance kisi aur field me hai,
 * to sirf ye ek constant badalna.
 */
export const BALANCE_FIELD = 'walletBalancePaise';

const isDuplicateKey = (e: any) => e?.code === 11000;

export async function getWalletBalancePaise(userId: number): Promise<number> {
  const user: any = await collection('users').findOne(
    { id: userId },
    { projection: { [BALANCE_FIELD]: 1 } },
  );
  return Math.max(0, Math.round(Number(user?.[BALANCE_FIELD] ?? 0)));
}

/**
 * Wallet me paisa add karta hai. (refType, refId) par unique index hai,
 * isliye same payment dobara credit nahi ho sakta.
 * Return: credited=false matlab ye payment pehle hi credit ho chuka hai.
 */
export async function creditWallet(
  userId: number,
  amountPaise: number,
  meta: { refType: string; refId: number | string; note?: string },
): Promise<{ credited: boolean; balancePaise: number }> {
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    throw new Error('Invalid credit amount');
  }

  const now = new Date();

  try {
    await collection('wallet_ledger').insertOne({
      id: await nextId('wallet_ledger'),
      userId,
      type: 'credit',
      refType: meta.refType,
      refId: meta.refId,
      amountPaise,
      note: meta.note ?? null,
      createdAt: now,
    });
  } catch (e) {
    if (isDuplicateKey(e)) {
      return { credited: false, balancePaise: await getWalletBalancePaise(userId) };
    }
    throw e;
  }

  try {
    await collection('users').updateOne(
      { id: userId },
      { $inc: { [BALANCE_FIELD]: amountPaise }, $set: { updatedAt: now } },
    );
  } catch (e) {
    // Balance update fail hua to ledger entry hata do, taaki retry me dobara credit ho sake.
    await collection('wallet_ledger').deleteOne({ refType: meta.refType, refId: meta.refId });
    throw e;
  }

  return { credited: true, balancePaise: await getWalletBalancePaise(userId) };
}