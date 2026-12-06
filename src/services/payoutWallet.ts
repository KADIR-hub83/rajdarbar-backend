import type { ClientSession } from 'mongodb';
import { collection, nextId } from '../db/mongo.js';

const ACCOUNTS = 'virtual_points_accounts';
const LEDGER = 'virtual_points_ledger';
const BAL = 'balance'; // ← account doc me balance ka field name

export class InsufficientBalance extends Error {}

export async function getBalance(userId: number | string): Promise<number> {
  const a = await collection(ACCOUNTS).findOne({ userId });
  return Number((a as any)?.[BAL] ?? 0);
}

async function writeLedger(
  session: ClientSession,
  userId: number | string,
  kind: string,
  delta: number,
  balanceAfter: number,
  ref: string,
) {
  await collection(LEDGER).insertOne(
    {
      id: await nextId('virtual_points_ledger'),
      userId,
      kind,
      amount: delta,
      points: delta,
      balanceAfter,
      ref,
      createdAt: new Date(),
    } as any,
    { session },
  );
}

/** Amount atomically cut karta hai. Balance kam ho to InsufficientBalance. */
export async function hold(session: ClientSession, userId: number | string, amount: number, ref: string) {
  const r = await collection(ACCOUNTS).findOneAndUpdate(
    { userId, [BAL]: { $gte: amount } } as any,
    { $inc: { [BAL]: -amount }, $set: { updatedAt: new Date() } } as any,
    { session, returnDocument: 'after' },
  );
  if (!r) throw new InsufficientBalance();
  await writeLedger(session, userId, 'withdraw_hold', -amount, Number((r as any)[BAL]), ref);
}

/** Reject par refund. */
export async function release(session: ClientSession, userId: number | string, amount: number, ref: string) {
  const r = await collection(ACCOUNTS).findOneAndUpdate(
    { userId } as any,
    { $inc: { [BAL]: amount }, $set: { updatedAt: new Date() } } as any,
    { session, returnDocument: 'after' },
  );
  if (!r) throw new Error('Wallet account not found for refund');
  await writeLedger(session, userId, 'withdraw_refund', amount, Number((r as any)[BAL]), ref);
}