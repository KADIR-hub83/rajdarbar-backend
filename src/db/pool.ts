import pg from 'pg';
import { env } from '../config/env.js';

pg.types.setTypeParser(20, (v) => Number(v));      // bigint
pg.types.setTypeParser(1700, (v) => Number(v));    // numeric
pg.types.setTypeParser(1082, (v) => v);            // date stays 'YYYY-MM-DD'

export const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });
export type DB = pg.Pool | pg.PoolClient;

export async function q<T = any>(sql: string, params: any[] = [], db: DB = pool): Promise<T[]> {
  return (await db.query(sql, params)).rows as T[];
}
export async function one<T = any>(sql: string, params: any[] = [], db: DB = pool): Promise<T | undefined> {
  return (await db.query(sql, params)).rows[0] as T | undefined;
}
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}
export const isUniqueViolation = (e: any) => e?.code === '23505';
