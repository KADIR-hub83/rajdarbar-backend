import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, type WebSocket } from 'ws';
import { env } from './config/env.js';
import { collection } from './db/mongo.js';
import { bus } from './lib/events.js';

/**
 * One socket endpoint, two audiences. The first message must be {type:'auth', token, role?:'admin'|'user'} within 5s.
 *  - admin sockets receive {type:'activity'} nudges (existing behaviour)
 *  - admin AND user sockets receive {type:'chart_rates', ...public snapshot}
 * Only the public chart snapshot is ever sent to users: no user or admin data is broadcast.
 */
type Role = 'admin' | 'user';
const MAX_SOCKETS = 20_000;

export function attachWebSocket(server: Server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
  const admins = new Set<WebSocket>();
  const users = new Set<WebSocket>();

  async function authenticate(token: string, role: Role): Promise<boolean> {
    if (role === 'admin') {
      const p: any = jwt.verify(token, env.JWT_ADMIN_SECRET, { audience: 'admin', issuer: 'points-platform' });
      const [session, admin] = await Promise.all([
        collection<any>('user_sessions').findOne({ id: p.sid, adminId: Number(p.sub), revokedAt: null, expiresAt: { $gt: new Date() } }),
        collection<any>('admins').findOne({ id: Number(p.sub), status: 'active', deletedAt: null }),
      ]);
      return !!session && !!admin;
    }
    const p: any = jwt.verify(token, env.JWT_USER_SECRET, { audience: 'user', issuer: 'points-platform' });
    const [session, user] = await Promise.all([
      collection<any>('user_sessions').findOne({ id: p.sid, userId: Number(p.sub), revokedAt: null, expiresAt: { $gt: new Date() } }),
      collection<any>('users').findOne({ id: Number(p.sub), status: 'active', deletedAt: null }, { projection: { id: 1 } }),
    ]);
    return !!session && !!user;
  }

  wss.on('connection', (ws) => {
    if (wss.clients.size > MAX_SOCKETS) return ws.close(1013, 'busy');
    const timer = setTimeout(() => ws.close(4001, 'auth timeout'), 5000);
    let done = false;
    (ws as any).isAlive = true;
    ws.on('pong', () => { (ws as any).isAlive = true; });

    ws.on('message', async (raw) => {
      if (done) return;
      try {
        const m = JSON.parse(raw.toString());
        if (m.type !== 'auth' || typeof m.token !== 'string') return;
        const role: Role = m.role === 'user' ? 'user' : 'admin'; // omitted role = old admin dashboard
        if (!(await authenticate(m.token, role))) return ws.close(4003, 'unauthorized');
        done = true; clearTimeout(timer);
        (role === 'admin' ? admins : users).add(ws);
        ws.send(JSON.stringify({ type: 'ready' }));
      } catch { ws.close(4003, 'unauthorized'); }
    });
    ws.on('close', () => { clearTimeout(timer); admins.delete(ws); users.delete(ws); });
    ws.on('error', () => ws.terminate());
  });

  // drop half-open connections (mobile networks) so the sets cannot leak
  const heartbeat = setInterval(() => {
    for (const c of wss.clients) {
      if ((c as any).isAlive === false) { c.terminate(); continue; }
      (c as any).isAlive = false; c.ping();
    }
  }, 30_000);
  wss.on('close', () => clearInterval(heartbeat));

  let pending: NodeJS.Timeout | null = null; const events = new Set<string>();
  bus.on('activity', (e: { event: string }) => { // coalesce bursts into one message per 500ms
    events.add(e.event);
    if (pending) return;
    pending = setTimeout(() => {
      const msg = JSON.stringify({ type: 'activity', events: [...events], at: new Date().toISOString() });
      events.clear(); pending = null;
      for (const c of admins) if (c.readyState === c.OPEN) c.send(msg);
    }, 500);
  });

  // chart rates: sent immediately (tiny payload), via Redis pub/sub when several instances run
  bus.on('realtime', (m: { topic: string; payload: unknown }) => {
    if (m.topic !== 'chart_rates') return;
    const msg = JSON.stringify({ type: 'chart_rates', ...(m.payload as object) });
    for (const set of [admins, users]) for (const c of set) if (c.readyState === c.OPEN) c.send(msg);
  });

  return wss;
}