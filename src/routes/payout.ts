import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import * as svc from '../services/payout.js';

export const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { fn(req, res).catch(next); };

/** Apne auth middleware ke hisaab se yahan badlein (req.user.id / req.userId ...). */
export const userIdOf = (req: Request): number | string => {
  const r = req as any;
  const raw = r.user?.id ?? r.user?.userId ?? r.userId ?? r.auth?.userId ?? r.auth?.sub;
  if (raw === undefined || raw === null) throw new svc.PayoutError(401, 'Unauthorized');
  return /^\d+$/.test(String(raw)) ? Number(raw) : raw;
};

export const payoutErrorHandler = (err: any, _req: Request, res: Response, next: NextFunction) => {
  if (err instanceof svc.PayoutError) {
    return res.status(err.status).json({ error: { code: 'PAYOUT_ERROR', message: err.message } });
  }
  next(err);
};

export const payoutRouter = Router();

payoutRouter.get('/payment-methods', wrap(async (req, res) => res.json(await svc.listMethods(userIdOf(req)))));
payoutRouter.post('/payment-methods', wrap(async (req, res) => res.status(201).json(await svc.addMethod(userIdOf(req), req.body))));
payoutRouter.post('/payment-methods/:id/default', wrap(async (req, res) => res.json(await svc.setDefault(userIdOf(req), req.params.id))));
payoutRouter.delete('/payment-methods/:id', wrap(async (req, res) => res.json(await svc.removeMethod(userIdOf(req), req.params.id))));

payoutRouter.get('/withdrawals', wrap(async (req, res) => res.json(await svc.listWithdrawals(userIdOf(req)))));
payoutRouter.post('/withdrawals', wrap(async (req, res) => res.status(201).json(await svc.requestWithdrawal(userIdOf(req), req.body))));

payoutRouter.use(payoutErrorHandler);