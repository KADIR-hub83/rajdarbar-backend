import type { Request } from 'express';
import { collection, nextId } from '../db/mongo.js';
import { clientIp } from '../lib/http.js';

export async function audit(
  req: Request,
  action: string,
  target?: { type: string; id: string | number },
  details: object = {},
  _db?: any
) {
  await collection('admin_activity_logs').insertOne({
    id: await nextId('admin_activity_logs'),
    adminId: req.admin?.id ?? null,
    action,
    targetType: target?.type ?? null,
    targetId: target ? String(target.id) : null,
    details,
    ip: clientIp(req),
    createdAt: new Date(),
  });
}
