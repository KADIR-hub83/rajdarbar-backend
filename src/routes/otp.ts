import { Router } from 'express';
import { z } from 'zod';
import { authLimiter, otpLimiter } from '../middleware/limits.js';
import { sendPhoneOtp, verifyPhoneOtp } from '../services/phoneOtp.js';

const r = Router();
const phone = z.string().trim().min(8).max(20);

/** POST /api/v1/otp/send  { phone, channel?: 'sms' | 'whatsapp' | 'auto' } */
r.post('/send', otpLimiter, async (req, res) => {
  const b = z.object({ phone, channel: z.enum(['sms', 'whatsapp', 'auto']).optional() }).parse(req.body);
  res.json({ ok: true, ...(await sendPhoneOtp(b.phone, b.channel, req.ip)) });
});

/** POST /api/v1/otp/verify  { phone, code } */
r.post('/verify', authLimiter, async (req, res) => {
  const b = z.object({ phone, code: z.string().regex(/^\d{6}$/, 'Code must be 6 digits') }).parse(req.body);
  res.json({ ok: true, ...(await verifyPhoneOtp(b.phone, b.code)) });
});

export default r;
