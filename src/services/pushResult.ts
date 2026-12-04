import { collection } from '../db/mongo.js';
import { businessDay, todaysResult } from './marketDay.js';
import { createCampaignRecord, deliver, getTemplate, render, resolveDevices } from './push.js';

/**
 * Automatic notifications for market results.
 * Every 20 seconds: for each market that has TODAY's result, tell the users who placed a bid in that market
 * (once for the open result, once for the full result). The text comes from the templates the admin edits.
 */

const RECENT_MS = 45 * 60_000; // an old result found after downtime / deploy is only marked as handled, never announced

const fmtResult = (r: string) => {
  const [o = '', j = '', c = ''] = r.split('-');
  return `${o || '***'}-${j ? j.padEnd(2, '*') : '**'}-${c || '***'}`;
};

async function notifyBidders(m: any, stage: 'open' | 'close', result: string, arrivedMs: number) {
  const t = await getTemplate(stage === 'open' ? 'open_result' : 'close_result');
  if (!t.enabled) return;

  // users who bid on this market before the result arrived
  const rows = await collection('market_bids').aggregate([
    { $match: { marketId: m.id, createdAt: { $gte: new Date(arrivedMs - 20 * 3600_000), $lt: new Date(arrivedMs) } } },
    { $group: { _id: '$userId', bids: { $sum: 1 } } },
  ]).toArray();
  if (!rows.length) return;

  const bidsOf = new Map<number, number>(rows.map((r: any) => [r._id as number, r.bids as number]));
  const userIds = [...bidsOf.keys()];
  const devices = await resolveDevices({ type: 'users', userIds }, 'results');

  const needName = `${t.title} ${t.body}`.includes('{name}');
  const names = new Map<number, string>();
  if (needName) {
    const [us, ps] = await Promise.all([
      collection('users').find({ id: { $in: userIds } }, { projection: { id: 1, username: 1 } }).toArray(),
      collection('user_profiles').find({ userId: { $in: userIds } }, { projection: { userId: 1, fullName: 1 } }).toArray(),
    ]);
    us.forEach((u: any) => names.set(u.id, u.username));
    ps.forEach((p: any) => p.fullName && names.set(p.userId, String(p.fullName).split(' ')[0]));
  }

  const parts = result.split('-');
  const common = { market: m.displayName || m.name, result: fmtResult(result), open: parts[0] ?? '', jodi: parts[1] ?? '', close: parts[2] ?? '' };
  const payloadFor = (userId: number | null) => {
    const vars = { ...common, bids: userId ? bidsOf.get(userId) ?? 0 : 0, name: (userId && names.get(userId)) || 'Player' };
    return { title: render(t.title, vars), body: render(t.body, vars), imageUrl: t.imageUrl || null, route: t.route || null };
  };

  const sample = payloadFor(userIds[0]);
  const id = await createCampaignRecord({
    kind: stage === 'open' ? 'open_result' : 'close_result', title: sample.title, body: sample.body, imageUrl: sample.imageUrl, route: sample.route,
    audience: { type: 'market_bidders', marketId: m.id }, marketId: m.id, marketName: common.market, createdBy: null, targets: devices.length,
  });
  const r = await deliver(devices, (d) => payloadFor(d.userId));
  await collection('push_campaigns').updateOne({ id }, { $set: { status: 'done', sent: r.sent, failed: r.failed, invalid: r.invalid, error: r.firstError, finishedAt: new Date() } });
}

export async function checkResultPushes(nowMs = Date.now()) {
  const markets = await collection('markets').find({ visible: true, result: { $nin: ['', null] } }).toArray();

  for (const m of markets as any[]) {
    const fresh = todaysResult(m, nowMs);
    if (!fresh) continue;
    const parts = fresh.split('-').filter(Boolean);
    const day = businessDay(nowMs, m.time);
    const arrived = new Date(m.resultUpdatedAt).getTime();

    // full result first: if it arrives in one go, the "open result" message is skipped
    const stages: { stage: 'open' | 'close'; ready: boolean; field: string }[] = [
      { stage: 'close', ready: parts.length === 3, field: 'pushCloseDay' },
      { stage: 'open', ready: parts.length >= 2, field: 'pushOpenDay' },
    ];

    for (const s of stages) {
      if (!s.ready || m[s.field] === day) continue;
      const claim = await collection('markets').updateOne({ id: m.id, [s.field]: { $ne: day } }, { $set: { [s.field]: day } }); // atomic: only one server instance wins
      if (!claim.modifiedCount) continue;
      m[s.field] = day;
      if (s.stage === 'close' && m.pushOpenDay !== day) {
        await collection('markets').updateOne({ id: m.id }, { $set: { pushOpenDay: day } });
        m.pushOpenDay = day;
      }
      if (nowMs - arrived > RECENT_MS) continue;
      await notifyBidders(m, s.stage, fresh, arrived).catch((e) => console.error('[push] result notification failed', m.name, e));
    }
  }
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startResultPushWatcher() {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await checkResultPushes(); } catch (e) { console.error('[push] watcher error', e); } finally { running = false; }
  }, 20_000);
  timer.unref();
}