
import { randomBytes } from 'node:crypto';
import type { ClientSession, Document } from 'mongodb';
import { collection, nextId, withMongoTransaction } from '../db/mongo.js';
import { HttpError } from '../lib/errors.js';
import { applyPoints } from './points.js';

type Stored<T> = T & Document;

export type ReferralSettings = {
  enabled: boolean;
  referrerRewardEnabled: boolean;
  inviteeRewardEnabled: boolean;
  referrerRewardPoints: number;
  inviteeRewardPoints: number;
  leaderboardBonusEnabled: boolean;
  leaderboardBonusPoints: number;
  agentEnabled: boolean;
  agentReferralThreshold: number;
  agentBonusPoints: number;
  updatedAt: Date;
};

export type ReferralProfile = {
  userId: number;
  referralCode: string;
  referredBy: number | null;
  createdAt: Date;
};

export type ReferralEvent = {
  id: number;
  referrerId: number;
  referredUserId: number;
  referralCode: string;
  status: 'pending' | 'verified' | 'rejected';
  createdAt: Date;
  verifiedAt: Date | null;
};

const DEFAULT_SETTINGS: ReferralSettings = {
  enabled: false,
  referrerRewardEnabled: false,
  inviteeRewardEnabled: false,
  referrerRewardPoints: 0,
  inviteeRewardPoints: 0,
  leaderboardBonusEnabled: false,
  leaderboardBonusPoints: 0,
  agentEnabled: false,
  agentReferralThreshold: 10,
  agentBonusPoints: 0,
  updatedAt: new Date(),
};

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

function createCode(): string {
  return randomBytes(5).toString('hex').toUpperCase();
}

/**
 * Return a user's referral code.
 * If the user has no code yet, create one.
 */
export async function ensureReferralCode(
  userId: number,
): Promise<string> {
  const profiles = collection<Stored<ReferralProfile>>(
    'referral_profiles',
  );

  const existing = await profiles.findOne({ userId });

  if (existing?.referralCode) {
    return existing.referralCode;
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    const referralCode = createCode();

    try {
      await profiles.insertOne({
        userId,
        referralCode,
        referredBy: null,
        createdAt: new Date(),
      } as Stored<ReferralProfile>);

      return referralCode;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) {
        throw error;
      }

      const raced = await profiles.findOne({ userId });
      if (raced?.referralCode) {
        return raced.referralCode;
      }
    }
  }

  throw new HttpError(
    500,
    'REFERRAL_CODE_GENERATION_FAILED',
    'Could not generate a referral code',
  );
}

/**
 * Admin-configurable referral settings.
 * Rewards are virtual points only in this implementation.
 */
export async function getReferralSettings(): Promise<ReferralSettings> {
  const settings = collection<Stored<ReferralSettings>>(
    'referral_settings',
  );

  const current = await settings.findOne({ key: 'default' } as any);

  if (!current) {
    await settings.updateOne(
      { key: 'default' } as any,
      {
        $setOnInsert: {
          ...DEFAULT_SETTINGS,
          key: 'default',
        },
      },
      { upsert: true },
    );
  }

  const saved = await settings.findOne({ key: 'default' } as any);

  return {
    ...DEFAULT_SETTINGS,
    ...(saved as ReferralSettings | null),
  };
}

/**
 * Update referral configuration.
 * Admin route must apply its own permission checks.
 */
export async function updateReferralSettings(
  input: Partial<Omit<ReferralSettings, 'updatedAt'>>,
): Promise<ReferralSettings> {
  const allowed: (keyof Omit<ReferralSettings, 'updatedAt'>)[] = [
    'enabled',
    'referrerRewardEnabled',
    'inviteeRewardEnabled',
    'referrerRewardPoints',
    'inviteeRewardPoints',
    'leaderboardBonusEnabled',
    'leaderboardBonusPoints',
    'agentEnabled',
    'agentReferralThreshold',
    'agentBonusPoints',
  ];

  const update: Record<string, unknown> = {};

  for (const key of allowed) {
    if (input[key] !== undefined) {
      update[key] = input[key];
    }
  }

  for (const key of [
    'referrerRewardPoints',
    'inviteeRewardPoints',
    'leaderboardBonusPoints',
    'agentReferralThreshold',
    'agentBonusPoints',
  ]) {
    const value = update[key];

    if (
      value !== undefined &&
      (!Number.isSafeInteger(value) || Number(value) < 0)
    ) {
      throw new HttpError(
        400,
        'INVALID_REFERRAL_SETTING',
        `${key} must be a non-negative integer`,
      );
    }
  }

  update.updatedAt = new Date();

  const settings = collection<Stored<ReferralSettings>>(
    'referral_settings',
  );

  await settings.updateOne(
    { key: 'default' } as any,
    {
      $set: update,
      $setOnInsert: { key: 'default' },
    },
    { upsert: true },
  );

  return getReferralSettings();
}

/**
 * Attribute a new user to a referral code.
 * Call this during signup after user creation.
 * Duplicate attribution is blocked.
 */
export async function attributeReferral(
  referredUserId: number,
  rawCode?: string | null,
): Promise<void> {
  if (!rawCode?.trim()) {
    return;
  }

  const settings = await getReferralSettings();

  if (!settings.enabled) {
    throw new HttpError(
      400,
      'REFERRALS_DISABLED',
      'Referral registration is currently disabled',
    );
  }

  const referralCode = normalizeCode(rawCode);

  const profiles = collection<Stored<ReferralProfile>>(
    'referral_profiles',
  );

  const referrer = await profiles.findOne({ referralCode });

  if (!referrer) {
    throw new HttpError(
      400,
      'INVALID_REFERRAL_CODE',
      'Referral code is invalid',
    );
  }

  if (referrer.userId === referredUserId) {
    throw new HttpError(
      400,
      'SELF_REFERRAL_NOT_ALLOWED',
      'You cannot use your own referral code',
    );
  }

  const existing = await collection<Stored<ReferralEvent>>(
    'referral_events',
  ).findOne({ referredUserId });

  if (existing) {
    throw new HttpError(
      409,
      'REFERRAL_ALREADY_APPLIED',
      'Referral code has already been applied',
    );
  }

  await profiles.updateOne(
    { userId: referredUserId },
    {
      $set: {
        referredBy: referrer.userId,
      },
    },
  );

  await collection<Stored<ReferralEvent>>(
    'referral_events',
  ).insertOne({
    id: await nextId('referral_events'),
    referrerId: referrer.userId,
    referredUserId,
    referralCode,
    status: 'pending',
    createdAt: new Date(),
    verifiedAt: null,
  } as Stored<ReferralEvent>);
}

/**
 * Referral dashboard summary.
 */
export async function getReferralSummary(userId: number) {
  const referralCode = await ensureReferralCode(userId);

  const events = collection<Stored<ReferralEvent>>(
    'referral_events',
  );

  const [total, verified, pending] = await Promise.all([
    events.countDocuments({ referrerId: userId }),
    events.countDocuments({
      referrerId: userId,
      status: 'verified',
    }),
    events.countDocuments({
      referrerId: userId,
      status: 'pending',
    }),
  ]);

  return {
    referralCode,
    referralLink: `/signup?ref=${encodeURIComponent(referralCode)}`,
    totalReferrals: total,
    verifiedReferrals: verified,
    pendingReferrals: pending,
  };
}

/**
 * Leaderboard based on verified referral registrations.
 */

/**
 * Worldwide leaderboard based on verified referral registrations.
 * Returns inviter name, user ID, verified referral count, rank,
 * configured virtual-points bonus and current user's ranking.
 */
export async function getReferralLeaderboard(
  limit = 20,
  currentUserId?: number,
) {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));

  const events = collection<Stored<ReferralEvent>>('referral_events');
  const users = collection('users');

  const settings = await getReferralSettings();

  const bonusPoints =
    settings.leaderboardBonusEnabled &&
    Number.isSafeInteger(settings.leaderboardBonusPoints) &&
    settings.leaderboardBonusPoints > 0
      ? settings.leaderboardBonusPoints
      : 0;

  const grouped = await events
    .aggregate([
      {
        $match: {
          status: 'verified',
        },
      },
      {
        $group: {
          _id: '$referrerId',
          referralCount: {
            $sum: 1,
          },
        },
      },
      {
        $sort: {
          referralCount: -1,
          _id: 1,
        },
      },
      {
        $lookup: {
          from: 'users',
          let: {
            referrerId: '$_id',
          },
          pipeline: [
            {
              $match: {
                $expr: {
                  $eq: ['$id', '$$referrerId'],
                },
              },
            },
            {
              $project: {
                _id: 0,
                name: 1,
                fullName: 1,
                username: 1,
                displayName: 1,
              },
            },
            {
              $limit: 1,
            },
          ],
          as: 'user',
        },
      },
      {
        $unwind: {
          path: '$user',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $project: {
          _id: 0,
          userId: {
            $toString: '$_id',
          },
          name: {
            $ifNull: [
              '$user.name',
              {
                $ifNull: [
                  '$user.fullName',
                  {
                    $ifNull: [
                      '$user.displayName',
                      {
                        $ifNull: ['$user.username', 'User'],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          referralCount: 1,
        },
      },
    ])
    .toArray();

  const ranked = grouped.map((item: any, index: number) => ({
    rank: index + 1,
    userId: String(item.userId ?? ''),
    name: String(item.name ?? 'User'),
    referralCount: Number(item.referralCount ?? 0),
    bonusPoints,
  }));

  const items = ranked.slice(0, safeLimit);

  const currentUser = currentUserId
    ? ranked.find((item) => item.userId === String(currentUserId))
    : undefined;

  return {
    items,
    currentUser: {
      rank: currentUser?.rank ?? null,
      referralCount: currentUser?.referralCount ?? 0,
    },
  };
}


/**
 * Admin verifies one referral.
 * Event verification and reward credits are atomic.
 * All rewards are virtual points only.
 */
export async function verifyReferralEvent(
  eventId: number,
  adminId: number,
): Promise<{ verified: boolean; rewards: number }> {
  return withMongoTransaction(async (session: ClientSession) => {
    const events = collection<Stored<ReferralEvent>>('referral_events');

    const event = await events.findOne(
      { id: eventId },
      { session },
    );

    if (!event) {
      throw new HttpError(404, 'REFERRAL_NOT_FOUND', 'Referral event not found');
    }

    if (event.status === 'verified') {
      return { verified: true, rewards: 0 };
    }

    if (event.status !== 'pending') {
      throw new HttpError(
        409,
        'REFERRAL_NOT_PENDING',
        'Only pending referrals can be verified',
      );
    }

    const settings = await getReferralSettings();

    if (!settings.enabled) {
      throw new HttpError(
        400,
        'REFERRALS_DISABLED',
        'Referral system is disabled',
      );
    }

    const updated = await events.updateOne(
      { id: eventId, status: 'pending' },
      {
        $set: {
          status: 'verified',
          verifiedAt: new Date(),
          verifiedBy: adminId,
        },
      },
      { session },
    );

    if (updated.modifiedCount !== 1) {
      throw new HttpError(
        409,
        'REFERRAL_ALREADY_PROCESSED',
        'Referral was already processed',
      );
    }

    const claims = collection('referral_reward_claims');
    let totalRewards = 0;

    const creditOnce = async (
      userId: number,
      rewardType: string,
      amount: number,
    ) => {
      if (!Number.isSafeInteger(amount) || amount <= 0) return;

      await claims.insertOne(
        {
          eventId,
          userId,
          rewardType,
          amount,
          createdAt: new Date(),
        } as any,
        { session },
      );

      await applyPoints(session, {
        userId,
        kind: 'referral_reward',
        amount,
        reason: `Referral reward (${rewardType}) for event ${eventId}`,
        refType: 'referral',
        refId: eventId,
      });

      // In-app notification is created atomically with the reward credit.
      const now = new Date();
      await collection('notifications').insertOne(
        {
          id: await nextId('notifications'),
          userId,
          type: 'points',
          title: 'Referral reward credited 🎉',
          body: `+${amount} virtual points have been credited as your ${rewardType} referral reward. Event #${eventId}.`,
          createdBy: null,
          expiresAt: null,
          createdAt: now,
          deletedAt: null,
        },
        { session },
      );

      totalRewards += amount;
    };

    if (settings.referrerRewardEnabled) {
      await creditOnce(
        event.referrerId,
        'referrer',
        settings.referrerRewardPoints,
      );
    }

    if (settings.inviteeRewardEnabled) {
      await creditOnce(
        event.referredUserId,
        'invitee',
        settings.inviteeRewardPoints,
      );
    }

    return {
      verified: true,
      rewards: totalRewards,
    };
  });
}

/**
 * Reject only pending referral records.
 */
export async function rejectReferralEvent(
  eventId: number,
  adminId: number,
): Promise<void> {
  const result = await collection<Stored<ReferralEvent>>(
    'referral_events',
  ).updateOne(
    { id: eventId, status: 'pending' },
    {
      $set: {
        status: 'rejected',
        rejectedAt: new Date(),
        rejectedBy: adminId,
      },
    },
  );

  if (result.matchedCount !== 1) {
    throw new HttpError(
      409,
      'REFERRAL_NOT_PENDING',
      'Referral not found or already processed',
    );
  }
}