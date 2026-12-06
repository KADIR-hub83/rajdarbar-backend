import { Router } from 'express';
import { getWalletBalancePaise } from '../services/wallet.js';

const router = Router();

// GET /api/v1/wallet/me  ->  { balance (rupees), balancePaise }
router.get('/me', async (req, res) => {
  const balancePaise = await getWalletBalancePaise(req.user!.id);
  return res.json({ balance: balancePaise / 100, balancePaise });
});

export default router;