import type { Request, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { collection } from '../db/mongo.js';
import { forbidden, HttpError, unauthorized } from '../lib/errors.js';
import { getSettings } from '../services/settings.js';

declare global {
  namespace Express {
    interface Request {
      user?: { id: number; sid: string; username: string };
      admin?: {
        id: number;
        sid: string;
        name: string;
        email: string;
        role: string;
        permissions: string[];
      };
    }
  }
}

const bearer = (req: Request) => {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : null;
};

const verify = (token: string, secret: string, aud: string): any => {
  try {
    return jwt.verify(token, secret, {
      audience: aud,
      issuer: 'points-platform',
    });
  } catch {
    throw unauthorized('Access token is invalid or expired', 'TOKEN_INVALID');
  }
};

export const requireUser: RequestHandler = async (req, _res, next) => {
  const token = bearer(req);
  if (!token) throw unauthorized();

  const payload = verify(token, env.JWT_USER_SECRET, 'user');
  const sid = payload.sid;
  const userId = Number(payload.sub);

  if (!sid || !Number.isSafeInteger(userId)) {
    throw unauthorized('Access token is invalid', 'TOKEN_INVALID');
  }

  const session = await collection('user_sessions').findOne({
    id: sid,
    userId,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  });

  if (!session) {
    throw unauthorized('Session has ended, please sign in again', 'SESSION_ENDED');
  }

  const user = await collection('users').findOne({
    id: userId,
    deletedAt: null,
  });

  if (!user) {
    throw unauthorized('Session has ended, please sign in again', 'SESSION_ENDED');
  }

  if (user.status !== 'active') {
    throw new HttpError(
      403,
      `ACCOUNT_${String(user.status).toUpperCase()}`,
      `Your account is ${user.status}`
    );
  }

  req.user = {
    id: userId,
    sid,
    username: user.username,
  };

  next();
};

export const maintenanceGuard: RequestHandler = async (_req, _res, next) => {
  if ((await getSettings()).maintenance_mode) {
    throw new HttpError(
      503,
      'MAINTENANCE',
      'The app is temporarily under maintenance'
    );
  }
  next();
};

export const requireAdmin: RequestHandler = async (req, _res, next) => {
  const token = bearer(req);
  if (!token) throw unauthorized();

  const payload = verify(token, env.JWT_ADMIN_SECRET, 'admin');
  const sid = payload.sid;
  const adminId = Number(payload.sub);

  if (!sid || !Number.isSafeInteger(adminId)) {
    throw unauthorized('Access token is invalid', 'TOKEN_INVALID');
  }

  const session = await collection('user_sessions').findOne({
    id: sid,
    adminId,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  });

  if (!session) {
    throw unauthorized('Session has ended, please sign in again', 'SESSION_ENDED');
  }

  const admin = await collection('admins').findOne({
    id: adminId,
    deletedAt: null,
  });

  if (!admin) {
    throw unauthorized('Session has ended, please sign in again', 'SESSION_ENDED');
  }

  if (admin.status !== 'active') {
    throw forbidden('Admin account is not active', 'ADMIN_INACTIVE');
  }

  const role = await collection('admin_roles').findOne({
    id: admin.roleId,
  });

  const permissionDocs = await collection('admin_permissions')
    .find({ roleId: admin.roleId })
    .toArray();

  const permissions = permissionDocs.map((p: any) => p.permission);

  req.admin = {
    id: admin.id,
    sid,
    name: admin.name,
    email: admin.email,
    role: role?.name ?? 'unknown',
    permissions,
  };

  (req as any).mustChangePassword = admin.mustChangePassword;
  next();
};

export const hasPerm = (req: Request, perm: string) =>
  !!req.admin &&
  (req.admin.permissions.includes('*') ||
    req.admin.permissions.includes(perm));

export const can = (perm: string): RequestHandler => (req, _res, next) => {
  if (!hasPerm(req, perm)) {
    throw forbidden(`Missing permission: ${perm}`, 'PERMISSION_DENIED');
  }
  next();
};
