import type { ClientSession, Document } from 'mongodb';
import { collection, nextId } from '../db/mongo.js';
import type { VirtualPointsAccount, VirtualPointsLedger } from '../models/types.js';
import { HttpError } from '../lib/errors.js';
import { emitActivity } from '../lib/events.js';

export type LedgerKind =
  | 'signup_bonus'
  | 'promo'
  | 'coupon'
  | 'admin_award'
  | 'admin_deduct'
  | 'game_stake'
  | 'game_win'
  | 'stake_refund'
  | 'referral_reward';

/** Points granted by the platform (counted as issued). */
export const ISSUED_KINDS = [
  'signup_bonus',
  'promo',
  'coupon',
  'admin_award',
  'referral_reward',
] as const;

export interface PointsChange {
  userId: number;
  kind: LedgerKind;
  amount: number;
  reason?: string;
  adminId?: number;
  refType?: string;
  refId?: number;
}

type StoredAccount = VirtualPointsAccount & Document;
type StoredLedger = VirtualPointsLedger & Document;

function validateChange(p: PointsChange) {
  if (!Number.isSafeInteger(p.amount) || p.amount === 0) {
    throw new HttpError(400, 'INVALID_POINTS_AMOUNT', 'Points amount must be a non-zero integer');
  }

  const positiveKinds: LedgerKind[] = [
    'signup_bonus',
    'promo',
    'coupon',
    'admin_award',
    'game_win',
    'stake_refund',
    'referral_reward',
  ];

  const negativeKinds: LedgerKind[] = [
    'admin_deduct',
    'game_stake',
  ];

  if (positiveKinds.includes(p.kind) && p.amount < 0) {
    throw new HttpError(400, 'INVALID_POINTS_AMOUNT', `${p.kind} must be a positive amount`);
  }

  if (negativeKinds.includes(p.kind) && p.amount > 0) {
    throw new HttpError(400, 'INVALID_POINTS_AMOUNT', `${p.kind} must be a negative amount`);
  }

  if (
    (p.kind === 'admin_award' || p.kind === 'admin_deduct') &&
    (!p.adminId || !p.reason?.trim())
  ) {
    throw new HttpError(400, 'INVALID_POINTS_CHANGE', 'Admin points changes require admin ID and reason');
  }
}

/**
 * Balance changes must be executed inside a MongoDB transaction.
 * A conditional update prevents overdrafts under concurrent deductions.
 * The ledger is append-only.
 */
export async function applyPoints(session: ClientSession, p: PointsChange) {
  validateChange(p);

  const accountCollection = collection<StoredAccount>('virtual_points_accounts');
  const ledgerCollection = collection<StoredLedger>('virtual_points_ledger');

  let updateResult;

  if (p.amount < 0) {
    updateResult = await accountCollection.updateOne(
      {
        userId: p.userId,
        balance: { $gte: Math.abs(p.amount) },
      },
      {
        $inc: { balance: p.amount },
        $set: { updatedAt: new Date() },
      },
      { session }
    );
  } else {
    updateResult = await accountCollection.updateOne(
      { userId: p.userId },
      {
        $inc: { balance: p.amount },
        $set: { updatedAt: new Date() },
      },
      { session }
    );
  }

  if (updateResult.matchedCount === 0) {
    const accountExists = await accountCollection.findOne(
      { userId: p.userId },
      { session, projection: { userId: 1 } }
    );

    if (!accountExists) {
      throw new HttpError(404, 'NO_ACCOUNT', 'Points account not found');
    }

    throw new HttpError(409, 'INSUFFICIENT_POINTS', 'Not enough virtual points');
  }

  const account = await accountCollection.findOne(
    { userId: p.userId },
    { session, projection: { balance: 1 } }
  );

  if (!account) {
    throw new HttpError(404, 'NO_ACCOUNT', 'Points account not found');
  }

  const ledgerEntry: VirtualPointsLedger = {
    id: await nextId('virtual_points_ledger'),
    userId: p.userId,
    kind: p.kind,
    amount: p.amount,
    balanceAfter: account.balance,
    reason: p.reason ?? null,
    adminId: p.adminId ?? null,
    refType: p.refType ?? null,
    refId: p.refId ?? null,
    createdAt: new Date(),
  };

  await ledgerCollection.insertOne(ledgerEntry, { session });

  emitActivity('points');

  return ledgerEntry;
}
