import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

const mk = (windowMs: number, limit: number, code = 'RATE_LIMITED') =>
  rateLimit({
    windowMs, limit: env.NODE_ENV === 'test' ? 10_000 : limit, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: { code, message: 'Too many requests, please slow down' } },
  });
export const globalLimiter = mk(60_000, 300);
export const authLimiter = mk(15 * 60_000, 40);
export const otpLimiter = mk(60 * 60_000, 15);
export const redeemLimiter = mk(60_000, 10);
