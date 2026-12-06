import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { bus } from './events.js';

/**
 * Cross-instance realtime bridge.
 * publishRealtime() -> Redis channel -> every backend instance -> local bus.
 * Without REDIS_URL it falls back to the local bus (single instance only).
 */
const CHANNEL = 'rajdarbar:realtime:v1';
const ORIGIN = randomUUID();

export type RealtimeMessage = { topic: 'chart_rates'; payload: unknown };

let pub: Redis | null = null;
let sub: Redis | null = null;

export async function startRealtime(): Promise<void> {
  if (!env.REDIS_URL || sub) return;

  pub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
  sub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  pub.on('error', (e) => console.error('[realtime:pub]', e.message));
  sub.on('error', (e) => console.error('[realtime:sub]', e.message));

  sub.on('message', (_ch, raw) => {
    try {
      const m = JSON.parse(raw) as { origin: string; msg: RealtimeMessage };
      if (m.origin === ORIGIN) return; // already delivered locally
      bus.emit('realtime', m.msg);
    } catch (e) {
      console.error('[realtime:parse]', e);
    }
  });
  await sub.subscribe(CHANNEL);
}

export async function publishRealtime(msg: RealtimeMessage): Promise<void> {
  bus.emit('realtime', msg); // this instance
  if (!pub) return;
  try {
    await pub.publish(CHANNEL, JSON.stringify({ origin: ORIGIN, msg }));
  } catch (e) {
    console.error('[realtime:publish]', e);
  }
}

export async function stopRealtime(): Promise<void> {
  await Promise.allSettled([pub?.quit(), sub?.quit()]);
  pub = sub = null;
}