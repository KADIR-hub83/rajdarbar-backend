import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, type WebSocket } from 'ws';
import { env } from './config/env.js';
import { collection } from './db/mongo.js';
import { bus } from './lib/events.js';

/** Realtime channel for admin dashboards. Client sends {type:'auth', token} within 5s, then receives {type:'activity'} nudges to refetch. */
export function attachWebSocket(server: Server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
  const authed = new Set<WebSocket>();
  wss.on('connection', (ws) => {
    const timer = setTimeout(() => ws.close(4001, 'auth timeout'), 5000);
    ws.on('message', async (raw) => {
      try {
        const m = JSON.parse(raw.toString());
        if (m.type !== 'auth') return;
        const p: any = jwt.verify(m.token, env.JWT_ADMIN_SECRET, { audience: 'admin', issuer: 'points-platform' });
        const session = await collection<any>('user_sessions').findOne({ id: p.sid, adminId: Number(p.sub), revokedAt: null, expiresAt: { $gt: new Date() } });
        const admin = session ? await collection<any>('admins').findOne({ id: Number(p.sub), status: 'active', deletedAt: null }) : null;
        const ok = !!session && !!admin;
        if (!ok) return ws.close(4003, 'unauthorized');
        clearTimeout(timer); authed.add(ws); ws.send(JSON.stringify({ type: 'ready' }));
      } catch { ws.close(4003, 'unauthorized'); }
    });
    ws.on('close', () => { clearTimeout(timer); authed.delete(ws); });
  });
  let pending: NodeJS.Timeout | null = null; const events = new Set<string>();
  bus.on('activity', (e: { event: string }) => { // coalesce bursts into one message per 500ms
    events.add(e.event);
    if (pending) return;
    pending = setTimeout(() => {
      const msg = JSON.stringify({ type: 'activity', events: [...events], at: new Date().toISOString() });
      events.clear(); pending = null;
      for (const c of authed) if (c.readyState === c.OPEN) c.send(msg);
    }, 500);
  });
  return wss;
}
