import { Router } from 'express';
import { z } from 'zod';
import { collection } from '../../db/mongo.js';
import { hashPassword, verifyPassword } from '../../lib/crypto.js';
import { HttpError } from '../../lib/errors.js';
import { plainText } from '../../lib/http.js';
import { requireAdmin } from '../../middleware/auth.js';
import { authLimiter } from '../../middleware/limits.js';
import { loginAdmin, passwordSchema } from '../../services/auth.js';
import { revokeAll, revokeSession, rotateSession } from '../../services/sessions.js';
import { audit } from '../../services/audit.js';

export const adminAuthPublic = Router();
adminAuthPublic.post('/login', authLimiter, async (req, res) => {
  const b = z.object({ email: z.string().trim().min(3).max(254), password: z.string().min(1).max(128) }).parse(req.body);
  res.json(await loginAdmin(req, b.email, b.password));
});
adminAuthPublic.post('/refresh', authLimiter, async (req, res) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(10).max(200) }).parse(req.body);
  const t = await rotateSession('admin', refreshToken);
  res.json({ accessToken: t.accessToken, refreshToken: t.refreshToken, expiresIn: t.expiresIn });
});

export const adminAuthPrivate = Router();
adminAuthPrivate.use(requireAdmin);
const me = (req: any) => ({ id: req.admin.id, name: req.admin.name, email: req.admin.email, role: req.admin.role, permissions: req.admin.permissions, mustChangePassword: !!req.mustChangePassword });
adminAuthPrivate.get('/me', async (req, res) => res.json(me(req)));
adminAuthPrivate.patch('/me', async (req, res) => {
  const { name } = z.object({ name: plainText(2, 80) }).parse(req.body);
  await collection('admins').updateOne(
    { id: req.admin!.id },
    { $set: { name, updatedAt: new Date() } }
  );
  req.admin!.name = name;
  res.json(me(req));
});
adminAuthPrivate.post('/change-password', async (req, res) => {
  const b = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(10).max(128).refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), 'Needs a letter and a number') }).parse(req.body);
  const a = await collection('admins').findOne({ id: req.admin!.id });
  if (!a || !(await verifyPassword(b.currentPassword, a.passwordHash))) {
    throw new HttpError(400, 'WRONG_PASSWORD', 'Current password is incorrect');
  }
  await collection('admins').updateOne(
    { id: req.admin!.id },
    { $set: { passwordHash: await hashPassword(b.newPassword), mustChangePassword: false, updatedAt: new Date() } }
  );
  await revokeAll('admin', req.admin!.id, req.admin!.sid);
  await audit(req, 'admin.password_changed', { type: 'admin', id: req.admin!.id });
  res.json({ ok: true });
});
adminAuthPrivate.post('/logout', async (req, res) => { await revokeSession(req.admin!.sid); res.json({ ok: true }); });
adminAuthPrivate.post('/logout-all', async (req, res) => { await revokeAll('admin', req.admin!.id); res.json({ ok: true }); });
adminAuthPrivate.get('/login-history', async (req, res) => {
  const items = await collection('login_history')
    .find({ adminId: req.admin!.id })
    .sort({ id: -1 })
    .limit(50)
    .toArray();

  res.json({
    items: items.map((x: any) => ({
      id: x.id,
      success: x.success,
      failure_reason: x.failureReason,
      ip: x.ip,
      user_agent: x.userAgent,
      created_at: x.createdAt,
    })),
  });
});
void passwordSchema;
