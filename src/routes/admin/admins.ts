import { Router } from 'express';
import { z } from 'zod';
import { collection, nextId, withMongoTransaction, isMongoDuplicateKey } from '../../db/mongo.js';
import { hashPassword } from '../../lib/crypto.js';
import { conflict, forbidden, notFound } from '../../lib/errors.js';
import { idParam, paged, pageQ, plainText } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import { audit } from '../../services/audit.js';
import { emailSchema } from '../../services/auth.js';
import { revokeAll } from '../../services/sessions.js';

export const PERMISSIONS = [
  'users.read', 'users.write', 'users.status', 'users.delete',
  'points.read', 'points.adjust', 'games.read', 'games.write',
  'predictions.read', 'predictions.manage', 'coupons.read', 'coupons.write',
  'reports.read', 'analytics.read', 'notifications.write',
  'tickets.read', 'tickets.write', 'logs.read', 'admins.read',
  'admins.write', 'roles.write', 'results.fetch.read', 'results.fetch.write', 'results.override', 'results.override', // replace

// with
'markets.read', 'markets.write', 'chartrates.read', 'chartrates.write', 'settings.read', 'settings.write',
] as const;

const r = Router();
const strongPw = z.string().min(10).max(128)
  .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), 'Needs a letter and a number');

const roleOf = async (name: string) => {
  const role = await collection('admin_roles').findOne({ name });
  if (!role) throw notFound('Role not found');
  return role;
};

async function guardTarget(req: any, targetId: number, opts: { allowSelf?: boolean } = {}) {
  const admin = await collection('admins').findOne({
    id: targetId,
    deletedAt: null,
  });

  if (!admin) throw notFound('Admin not found');

  const role = await collection('admin_roles').findOne({ id: admin.roleId });

  if (!opts.allowSelf && admin.id === req.admin.id) {
    throw forbidden('You cannot do this to your own account', 'SELF_ACTION');
  }

  if (role?.name === 'super_admin' && req.admin.role !== 'super_admin') {
    throw forbidden('Only a Super Admin can manage a Super Admin', 'SUPER_ONLY');
  }

  return {
    ...admin,
    name: String(admin.name ?? ''),
    email: String(admin.email ?? ''),
    roleId: Number(admin.roleId),
    role: role?.name ?? 'unknown',
    role_id: Number(admin.roleId),
  };
}

async function assertNotLastSuper(target: any) {
  if (target.role !== 'super_admin') return;

  const remaining = await collection('admins').countDocuments({
    id: { $ne: target.id },
    status: 'active',
    deletedAt: null,
    roleId: target.role_id,
  });

  if (remaining === 0) {
    throw conflict('At least one active Super Admin must remain', 'LAST_SUPER_ADMIN');
  }
}

/* Admins */
r.get('/admins', can('admins.read'), async (req, res) => {
  const p = pageQ.extend({
    search: z.string().max(80).optional(),
    status: z.enum(['active', 'suspended']).optional(),
  }).parse(req.query);

  const filter: any = { deletedAt: null };
  if (p.status) filter.status = p.status;

  if (p.search) {
    const search = p.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = [
      { name: { $regex: search, $options: 'i' } },
      { email: { $regex: search, $options: 'i' } },
    ];
  }

  const total = await collection('admins').countDocuments(filter);
  const items = await collection('admins')
    .find(filter)
    .sort({ id: 1 })
    .skip((p.page - 1) * p.pageSize)
    .limit(p.pageSize)
    .toArray();

  const roleIds = [...new Set(items.map((a: any) => a.roleId))];
  const roles = await collection('admin_roles')
    .find({ id: { $in: roleIds } })
    .toArray();

  const roleMap = new Map(roles.map((role: any) => [role.id, role]));

  res.json(paged(items.map((a: any) => {
    const role: any = roleMap.get(a.roleId);
    return {
      id: a.id,
      name: a.name,
      email: a.email,
      status: a.status,
      last_login_at: a.lastLoginAt ?? null,
      created_at: a.createdAt,
      role: role?.name ?? 'unknown',
      role_label: role?.label ?? 'Unknown',
    };
  }), total, p));
});

r.post('/admins', can('admins.write'), async (req, res) => {
  const b = z.object({
    name: plainText(2, 80),
    email: emailSchema,
    role: z.string(),
    password: strongPw,
  }).parse(req.body);

  const role = await roleOf(b.role);

  if (role.name === 'super_admin' && req.admin!.role !== 'super_admin') {
    throw forbidden('Only a Super Admin can create a Super Admin', 'SUPER_ONLY');
  }

  const now = new Date();
  const adminId = await nextId('admins');

  const admin = {
    id: adminId,
    name: b.name,
    email: b.email,
    emailLower: b.email.toLowerCase(),
    passwordHash: await hashPassword(b.password),
    roleId: role.id,
    status: 'active',
    mustChangePassword: true,
    failedLogins: 0,
    lockedUntil: null,
    lastLoginAt: null,
    createdBy: req.admin!.id,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };

  try {
    await collection('admins').insertOne(admin);
  } catch (e) {
    if (isMongoDuplicateKey(e)) {
      throw conflict('An admin with this email already exists', 'DUPLICATE');
    }
    throw e;
  }

  await audit(req, 'admin.create', { type: 'admin', id: adminId }, {
    email: b.email,
    role: role.name,
  });

  res.status(201).json({
    id: admin.id,
    name: admin.name,
    email: admin.email,
    status: admin.status,
    role: role.name,
  });
});

r.patch('/admins/:id', can('admins.write'), async (req, res) => {
  const id = idParam(req);
  const b = z.object({
    name: plainText(2, 80).optional(),
    role: z.string().optional(),
  }).parse(req.body);

  const target = await guardTarget(req, id);
  let roleId = target.roleId;

  if (b.role) {
    const role = await roleOf(b.role);

    if (role.name === 'super_admin' && req.admin!.role !== 'super_admin') {
      throw forbidden('Only a Super Admin can assign Super Admin', 'SUPER_ONLY');
    }

    if (role.name !== 'super_admin') await assertNotLastSuper(target);
    roleId = role.id;
  }

  await collection('admins').updateOne(
    { id },
    {
      $set: {
        ...(b.name !== undefined ? { name: b.name } : {}),
        roleId,
        updatedAt: new Date(),
      },
    }
  );

  await audit(req, 'admin.edit', { type: 'admin', id }, {
    before: { name: target.name, role: target.role },
    after: b,
  });

  res.json({ ok: true });
});

r.post('/admins/:id/status', can('admins.write'), async (req, res) => {
  const id = idParam(req);
  const { action } = z.object({
    action: z.enum(['suspend', 'reactivate']),
  }).parse(req.body);

  const target = await guardTarget(req, id);

  if (action === 'suspend') await assertNotLastSuper(target);

  await collection('admins').updateOne(
    { id },
    { $set: { status: action === 'suspend' ? 'suspended' : 'active', updatedAt: new Date() } }
  );

  if (action === 'suspend') await revokeAll('admin', id);

  await audit(req, `admin.${action}`, { type: 'admin', id });
  res.json({ ok: true });
});

r.delete('/admins/:id', can('admins.write'), async (req, res) => {
  const id = idParam(req);
  const target = await guardTarget(req, id);

  await assertNotLastSuper(target);

  const now = new Date();

  await collection('admins').updateOne(
    { id },
    { $set: { status: 'deleted', deletedAt: now, updatedAt: now } }
  );

  await revokeAll('admin', id);

  await audit(req, 'admin.delete', { type: 'admin', id }, {
    email: target.email,
  });

  res.json({ ok: true });
});

r.get('/admins/:id/logins', can('admins.read'), async (req, res) => {
  const p = pageQ.parse(req.query);
  const id = idParam(req);

  const filter = { adminId: id };
  const total = await collection('login_history').countDocuments(filter);
  const items = await collection('login_history')
    .find(filter)
    .sort({ id: -1 })
    .skip((p.page - 1) * p.pageSize)
    .limit(p.pageSize)
    .toArray();

  res.json(paged(items.map((x: any) => ({
    id: x.id,
    success: x.success,
    failure_reason: x.failureReason,
    ip: x.ip,
    user_agent: x.userAgent,
    created_at: x.createdAt,
  })), total, p));
});

r.get('/admins/:id/activity', can('logs.read'), async (req, res) => {
  const p = pageQ.parse(req.query);
  const id = idParam(req);

  const filter = { adminId: id };
  const total = await collection('admin_activity_logs').countDocuments(filter);
  const items = await collection('admin_activity_logs')
    .find(filter)
    .sort({ id: -1 })
    .skip((p.page - 1) * p.pageSize)
    .limit(p.pageSize)
    .toArray();

  res.json(paged(items.map((x: any) => ({
    id: x.id,
    action: x.action,
    target_type: x.targetType,
    target_id: x.targetId,
    details: x.details,
    ip: x.ip,
    created_at: x.createdAt,
  })), total, p));
});

/* Roles & permissions */
r.get('/roles', can('admins.read'), async (_req, res) => {
  const roles = await collection('admin_roles')
    .find({})
    .sort({ id: 1 })
    .toArray();

  const items = await Promise.all(roles.map(async (role: any) => {
    const permissions = await collection('admin_permissions')
      .find({ roleId: role.id })
      .sort({ permission: 1 })
      .toArray();

    const admins = await collection('admins').countDocuments({
      roleId: role.id,
      deletedAt: null,
    });

    return {
      id: role.id,
      name: role.name,
      label: role.label,
      description: role.description,
      is_system: role.isSystem,
      permissions: permissions.map((p: any) => p.permission),
      admins,
    };
  }));

  res.json({ permissionCatalog: PERMISSIONS, items });
});

const Perms = z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length);

r.post('/roles', can('roles.write'), async (req, res) => {
  const b = z.object({
    name: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
    label: plainText(2, 60),
    description: plainText(1, 200).optional(),
    permissions: Perms,
  }).parse(req.body);

  const roleId = await nextId('admin_roles');
  const role = {
    id: roleId,
    name: b.name,
    label: b.label,
    description: b.description ?? null,
    isSystem: false,
    createdAt: new Date(),
  };

  try {
    await withMongoTransaction(async (session) => {
      await collection('admin_roles').insertOne(role, { session });

      if (b.permissions.length) {
        await collection('admin_permissions').insertMany(
          b.permissions.map((permission) => ({ roleId, permission })),
          { session }
        );
      }
    });
  } catch (e) {
    if (isMongoDuplicateKey(e)) {
      throw conflict('Role name already exists', 'DUPLICATE');
    }
    throw e;
  }

  await audit(req, 'role.create', { type: 'role', id: roleId }, b);
  res.status(201).json({
    id: role.id,
    name: role.name,
    label: role.label,
    description: role.description,
    is_system: role.isSystem,
  });
});

r.put('/roles/:id/permissions', can('roles.write'), async (req, res) => {
  const id = idParam(req);
  const { permissions } = z.object({ permissions: Perms }).parse(req.body);

  const role = await collection('admin_roles').findOne({ id });
  if (!role) throw notFound('Role not found');

  if (role.name === 'super_admin') {
    throw forbidden('The Super Admin role cannot be changed', 'SYSTEM_ROLE');
  }

  await withMongoTransaction(async (session) => {
    await collection('admin_permissions').deleteMany({ roleId: id }, { session });

    if (permissions.length) {
      await collection('admin_permissions').insertMany(
        permissions.map((permission) => ({ roleId: id, permission })),
        { session }
      );
    }
  });

  await audit(req, 'role.permissions_update', { type: 'role', id }, {
    role: role.name,
    permissions,
  });

  res.json({ ok: true });
});

r.delete('/roles/:id', can('roles.write'), async (req, res) => {
  const id = idParam(req);
  const role = await collection('admin_roles').findOne({ id });

  if (!role) throw notFound('Role not found');
  if (role.isSystem) throw forbidden('Built-in roles cannot be deleted', 'SYSTEM_ROLE');

  const assigned = await collection('admins').findOne({ roleId: id });
  if (assigned) throw conflict('Reassign admins before deleting this role', 'ROLE_IN_USE');

  await withMongoTransaction(async (session) => {
    await collection('admin_permissions').deleteMany({ roleId: id }, { session });
    await collection('admin_roles').deleteOne({ id }, { session });
  });

  await audit(req, 'role.delete', { type: 'role', id }, {
    role: role.name,
  });

  res.json({ ok: true });
});

export default r;
