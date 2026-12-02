import { z } from 'zod';
import type { Request } from 'express';

export const pageQ = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export const offsetOf = (p: { page: number; pageSize: number }) => (p.page - 1) * p.pageSize;
export const paged = <T>(items: T[], total: number, p: { page: number; pageSize: number }) => ({
  items, page: p.page, pageSize: p.pageSize, total, totalPages: Math.max(1, Math.ceil(total / p.pageSize)),
});
export const likePattern = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;
export const idParam = (req: Request, name = 'id') => z.coerce.number().int().positive().parse(req.params[name]);
export const plainText = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine((s) => !/[<>]/.test(s), 'Angle brackets are not allowed');

/** Safe dynamic WHERE builder: every `?` in a fragment becomes the same positional parameter. */
export class Where {
  conds: string[] = [];
  params: any[] = [];
  add(sql: string, value?: any) {
    if (value === undefined || value === null || value === '') return this;
    this.params.push(value);
    this.conds.push(sql.replaceAll('?', `$${this.params.length}`));
    return this;
  }
  raw(sql: string) { this.conds.push(sql); return this; }
  get sql() { return this.conds.length ? 'WHERE ' + this.conds.join(' AND ') : ''; }
}

export const clientIp = (req: Request) => req.ip || req.socket.remoteAddress || '';
export const deviceOf = (req: Request, hint?: string) => (hint || (req.headers['x-device-info'] as string) || '').slice(0, 200) || null;
