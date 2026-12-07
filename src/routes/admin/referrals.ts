import { Router } from 'express';
import { z } from 'zod';
import { collection } from '../../db/mongo.js';
import { can } from '../../middleware/auth.js';
import {
  getReferralSettings,
  updateReferralSettings,
  verifyReferralEvent,
  rejectReferralEvent,
} from '../../services/referrals.js';

const r = Router();

r.get('/settings', async (_req, res, next) => {
  try {
    res.json({
      success: true,
      settings: await getReferralSettings(),
    });
  } catch (error) {
    next(error);
  }
});

r.patch('/settings', async (req, res, next) => {
  try {
    const schema = z.object({
      enabled: z.boolean().optional(),
      referrerRewardEnabled: z.boolean().optional(),
      inviteeRewardEnabled: z.boolean().optional(),
      referrerRewardPoints: z.number().int().min(0).optional(),
      inviteeRewardPoints: z.number().int().min(0).optional(),
      leaderboardBonusEnabled: z.boolean().optional(),
      leaderboardBonusPoints: z.number().int().min(0).optional(),
      agentEnabled: z.boolean().optional(),
      agentReferralThreshold: z.number().int().min(1).optional(),
      agentBonusPoints: z.number().int().min(0).optional(),
    });

    const input = schema.parse(req.body);
    const settings = await updateReferralSettings(input);

    res.json({ success: true, settings });
  } catch (error) {
    next(error);
  }
});

r.get('/events', async (req, res, next) => {
  try {
    const query = z.object({
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      status: z.enum(['pending', 'verified', 'rejected']).optional(),
    }).parse(req.query);

    const events = collection('referral_events');

    const filter = query.status ? { status: query.status } : {};

    const [items, total] = await Promise.all([
      events.find(filter)
        .sort({ createdAt: -1 })
        .skip((query.page - 1) * query.limit)
        .limit(query.limit)
        .toArray(),
      events.countDocuments(filter),
    ]);

    res.json({
      success: true,
      items,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        pages: Math.ceil(total / query.limit),
      },
    });
  } catch (error) {
    next(error);
  }
});

r.get('/agents', async (_req, res, next) => {
  try {
    const settings = await getReferralSettings();

    const agents = await collection('referral_events')
      .aggregate([
        { $match: { status: 'verified' } },
        {
          $group: {
            _id: '$referrerId',
            verifiedReferrals: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: 0,
            userId: '$_id',
            verifiedReferrals: 1,
            isAgent: {
              $gte: ['$verifiedReferrals', settings.agentReferralThreshold],
            },
          },
        },
        { $sort: { verifiedReferrals: -1 } },
      ])
      .toArray();

    res.json({
      success: true,
      agentEnabled: settings.agentEnabled,
      threshold: settings.agentReferralThreshold,
      agents,
    });
  } catch (error) {
    next(error);
  }
});
r.patch(
  '/events/:id/verify',
  can('users.write'),
  async (req, res, next) => {
    try {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const adminId = req.admin!.id;

      const result = await verifyReferralEvent(id, adminId);

      res.json({
        success: true,
        message: 'Referral verified',
        ...result,
      });
    } catch (error) {
      next(error);
    }
  },
);

r.patch(
  '/events/:id/reject',
  can('users.write'),
  async (req, res, next) => {
    try {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const adminId = req.admin!.id;

      await rejectReferralEvent(id, adminId);

      res.json({
        success: true,
        message: 'Referral rejected',
      });
    } catch (error) {
      next(error);
    }
  },
);

export default r;
