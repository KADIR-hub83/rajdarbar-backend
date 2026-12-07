
import { Router } from 'express';
import { z } from 'zod';
import {
  ensureReferralCode,
  getReferralSummary,
  getReferralLeaderboard,
} from '../services/referrals.js';

const r = Router();

r.get('/code', async (req, res, next) => {
  try {
    const referralCode = await ensureReferralCode(req.user!.id);

    res.json({
      success: true,
      referralCode,
      referralLink: `/signup?ref=${encodeURIComponent(referralCode)}`,
    });
  } catch (error) {
    next(error);
  }
});

r.get('/summary', async (req, res, next) => {
  try {
    const summary = await getReferralSummary(req.user!.id);

    res.json({
      success: true,
      summary,
    });
  } catch (error) {
    next(error);
  }
});

r.get('/leaderboard', async (req, res, next) => {
  try {
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(10),
      })
      .parse(req.query);

    const result = await getReferralLeaderboard(
      query.limit,
      req.user!.id,
    );

    res.json({
      success: true,
      items: result.items,
      currentUser: result.currentUser,
    });
  } catch (error) {
    next(error);
  }
});

export default r;
