import { Redis } from 'ioredis';
import { env } from '../config/env.js';

const redis = env.REDIS_URL ? new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 }) : null;
redis?.on('error', (e) => console.error('[redis]', e.message));
const mem = new Map<string, { v: string; exp: number }>();

/** Cache JSON-serialisable results. Uses Redis when REDIS_URL is set, otherwise an in-process map. */
export async function cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  try {
    if (redis) {
      const hit = await redis.get(key);
      if (hit) return JSON.parse(hit);
    } else {
      const h = mem.get(key);
      if (h && h.exp > Date.now()) return JSON.parse(h.v);
    }
  } catch { /* cache failure must never break a request */ }
  const v = await load();
  try {
    const s = JSON.stringify(v);
    if (redis) await redis.set(key, s, 'EX', ttlSeconds); else mem.set(key, { v: s, exp: Date.now() + ttlSeconds * 1000 });
  } catch { /* ignore */ }
  return v;
}
export async function invalidate(prefix: string) {
  for (const k of [...mem.keys()]) if (k.startsWith(prefix)) mem.delete(k);
  try { if (redis) { const keys = await redis.keys(prefix + '*'); if (keys.length) await redis.del(...keys); } } catch { /* ignore */ }
}
export const closeCache = async () => { try { await redis?.quit(); } catch { /* ignore */ } };
