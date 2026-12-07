import type { ClientSession } from 'mongodb';
import { collection, nextId, withMongoTransaction } from '../db/mongo.js';

// Ek hi wallet: main Wallet tab (/points) wala account.
export const ACCOUNTS = 'virtual_points_accounts';
export const LEDGER = 'virtual_points_ledger';
export const BAL = 'balance'; // ← Compass me account doc dekh kar field naam confirm karein

/** Balance rupees (points) me. */
export async function getWalletBalance(userId: number): Promise<number> {
  const a: any = await collection(ACCOUNTS).findOne({ userId } as any);
  return Number(a?.[BAL] ?? 0);
}

/** Purane callers ke liye: paise me. (/wallet/me route isi ko use karta hai) */
export async function getWalletBalancePaise(userId: number): Promise<number> {
  return Math.max(0, Math.round((await getWalletBalance(userId)) * 100));
}

/**
 * Wallet me paisa add karta hai (1 point = ₹1). Idempotent: (kind, ref) dobara credit nahi hota.
 * session do to usi transaction me chalta hai, warna apni transaction banata hai.
 */
export async function creditWallet(
  userId: number,
  amountPaise: number,
  meta: { refType: string; refId: number | string; note?: string },
  session?: ClientSession,
): Promise<{ credited: boolean; balancePaise: number }> {
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    throw new Error('Invalid credit amount');
  }

  const run = async (s: ClientSession) => {
    const ref = `${meta.refType}:${meta.refId}`;
    const dup = await collection(LEDGER).findOne(
      { ref, kind: meta.refType } as any,
      { session: s, projection: { _id: 1 } },
    );
    if (dup) return { credited: false, balancePaise: await getWalletBalancePaise(userId) };

    const points = amountPaise / 100;
    const now = new Date();

    const acc: any = await collection(ACCOUNTS).findOneAndUpdate(
      { userId } as any,
      { $inc: { [BAL]: points }, $set: { updatedAt: now }, $setOnInsert: { createdAt: now } } as any,
      { session: s, upsert: true, returnDocument: 'after' },
    );

    await collection(LEDGER).insertOne(
      {
        id: await nextId('virtual_points_ledger'),
        userId,
        kind: meta.refType,
        amount: points,
        points,
        balanceAfter: Number(acc?.[BAL] ?? points),
        ref,
        note: meta.note ?? null,
        createdAt: now,
      } as any,
      { session: s },
    );

    return { credited: true, balancePaise: Math.round(Number(acc?.[BAL] ?? 0) * 100) };
  };

  return session ? run(session) : withMongoTransaction(run);
}