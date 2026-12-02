import { Router } from 'express';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { collection, nextId } from '../../db/mongo.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { clientIp } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';

const r = Router();
const Config = z.object({
  enabled: z.boolean(),
  url: z.string().trim().max(2048),
  jsonPath: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_.-]+$/),
});
const MAX_BYTES = 64 * 1024;
const TIMEOUT = 8000;

function publicIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const a = ip.split('.').map(Number);
    return !(a[0] === 0 || a[0] === 10 || a[0] === 127 ||
      (a[0] === 169 && a[1] === 254) ||
      (a[0] === 172 && a[1] >= 16 && a[1] <= 31) ||
      (a[0] === 192 && a[1] === 168) ||
      (a[0] === 100 && a[1] >= 64 && a[1] <= 127) ||
      a[0] >= 224);
  }
  if (isIP(ip) === 6) {
    const s = ip.toLowerCase();
    // Permit global unicast only; reject IPv6 mapped and documentation addresses.
    return (s.startsWith('2') || s.startsWith('3')) &&
      !s.startsWith('2001:db8') && !s.startsWith('2001:0db8');
  }
  return false;
}

async function resolvePublic(host: string): Promise<string> {
  host = host.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (!publicIp(host)) throw badRequest('Blocked non-public source IP');
    return host;
  }
  const records = await lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some((x) => !publicIp(x.address))) {
    throw badRequest('Source host resolves to blocked IP address');
  }
  return records[0].address;
}

export async function fetchJson(source: string): Promise<any> {
  let url: URL;
  try { url = new URL(source); } catch { throw badRequest('Invalid source URL'); }
  if (url.protocol !== 'https:' || url.username || url.password ||
      (url.port && url.port !== '443')) {
    throw badRequest('Source must be HTTPS on port 443 without embedded credentials');
  }

  const ip = await resolvePublic(url.hostname);
  const family = isIP(ip);

  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'RajDarbar-ResultFetcher/1.0' },
      timeout: TIMEOUT,
      // Use the DNS address validated above; keep URL hostname for TLS verification.
      lookup: ((_host: string, _options: any, cb: any) => cb(null, ip, family)) as any,
    }, (res) => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        reject(new Error(`Source HTTP status ${res.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          req.destroy(new Error('Response exceeds 64 KB limit'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error('Invalid JSON response')); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Fetch timed out')));
    req.on('error', reject);
    req.end();
  });
}

export function pathValue(obj: any, path: string) {
  return path.split('.').reduce((v, key) => v == null ? undefined : v[key], obj);
}
function safeError(err: any) {
  return String(err?.message ?? 'Fetch failed')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .slice(0, 250);
}
async function audit(req: any, action: string, gameId: number, details: object = {}) {
  await collection('admin_activity_logs').insertOne({
    id: await nextId('admin_activity_logs'),
    adminId: req.admin?.id ?? null,
    action, targetType: 'game', targetId: String(gameId),
    details, ip: clientIp(req), createdAt: new Date(),
  });
}

// List game source settings and latest fetch status
r.get('/', can('results.fetch.read'), async (_req, res) => {
  const games = await collection('games').find({ deletedAt: null }).sort({ name: 1 }).toArray();
  const ids = games.map((g: any) => g.id);
  const [configs, latestLogs] = await Promise.all([
    collection('result_fetch_configs').find({ gameId: { $in: ids } }).toArray(),
    collection('result_fetch_logs').aggregate([
      { $match: { gameId: { $in: ids } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$gameId', log: { $first: '$$ROOT' } } },
    ]).toArray(),
  ]);
  const cfgMap = new Map(configs.map((x: any) => [x.gameId, x]));
  const logMap = new Map(latestLogs.map((x: any) => [x._id, x.log]));
  res.json({ items: games.map((g: any) => {
    const cfg: any = cfgMap.get(g.id) ?? {};
    const log: any = logMap.get(g.id) ?? null;
    return {
      gameId: g.id, gameName: g.name,
      min: g.config?.number_min ?? 0, max: g.config?.number_max ?? 9,
      enabled: cfg.enabled ?? false, url: cfg.url ?? '',
      jsonPath: cfg.jsonPath ?? 'result',
      lastFetchAt: log?.createdAt ?? null, lastStatus: log?.status ?? 'pending',
      lastError: log?.error ?? null, lastValue: log?.value ?? null,
    };
  }) });
});

// Save source configuration
r.patch('/:gameId', can('results.fetch.write'), async (req, res) => {
  const gameId = Number(req.params.gameId);
  if (!Number.isSafeInteger(gameId) || gameId < 1) throw badRequest('Invalid game ID');
  const b = Config.parse(req.body);
  const game = await collection('games').findOne({ id: gameId, deletedAt: null });
  if (!game) throw notFound('Game not found');
  if (b.enabled && !b.url) throw badRequest('Source URL is required when Auto Fetch is enabled');

  if (b.url) {
    let url: URL;
    try { url = new URL(b.url); } catch { throw badRequest('Invalid source URL'); }
    if (url.protocol !== 'https:' || url.username || url.password ||
        (url.port && url.port !== '443')) {
      throw badRequest('Source URL must be HTTPS on port 443 without credentials');
    }
    await resolvePublic(url.hostname);
  }

  await collection('result_fetch_configs').updateOne(
    { gameId },
    { $set: {
      gameId, enabled: b.enabled, url: b.url, jsonPath: b.jsonPath,
      updatedAt: new Date(), updatedBy: req.admin?.id ?? null,
    } },
    { upsert: true },
  );
  await audit(req, 'results.fetch.config_update', gameId, {
    enabled: b.enabled, jsonPath: b.jsonPath,
    host: b.url ? new URL(b.url).hostname : null,
  });
  res.json({ ok: true });
});

// Fetch source result now (does NOT settle the game round)
r.post('/:gameId/fetch', can('results.fetch.write'), async (req, res) => {
  const gameId = Number(req.params.gameId);
  if (!Number.isSafeInteger(gameId) || gameId < 1) throw badRequest('Invalid game ID');
  const [game, cfg] = await Promise.all([
    collection('games').findOne({ id: gameId, deletedAt: null }),
    collection('result_fetch_configs').findOne({ gameId }),
  ]);
  if (!game) throw notFound('Game not found');
  if (!cfg?.url) throw badRequest('Configure the source URL first');

  const logId = await nextId('result_fetch_logs');
  const startedAt = new Date();

  try {
    const json = await fetchJson(cfg.url);
    const raw = pathValue(json, cfg.jsonPath);
    const value = Number(raw);
    const min = Number(game.config?.number_min ?? 0);
    const max = Number(game.config?.number_max ?? 9);

    if (raw === undefined || raw === null || raw === '' ||
        !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`Result must be an integer between ${min} and ${max}`);
    }

    const createdAt = new Date();
    await collection('result_fetch_logs').insertOne({
      id: logId, gameId, status: 'success', value, error: null,
      startedAt, createdAt, adminId: req.admin?.id ?? null,
    });
    await collection('result_fetch_current').updateOne(
      { gameId },
      { $set: { gameId, value, source: 'external', fetchedAt: createdAt, fetchLogId: logId, updatedAt: createdAt } },
      { upsert: true },
    );
    await audit(req, 'results.fetch.manual', gameId, { status: 'success', value, logId });
    res.json({ ok: true, status: 'success', value, fetchedAt: createdAt });
  } catch (err: any) {
    const error = safeError(err);
    await collection('result_fetch_logs').insertOne({
      id: logId, gameId, status: 'failed', value: null, error,
      startedAt, createdAt: new Date(), adminId: req.admin?.id ?? null,
    });
    await audit(req, 'results.fetch.manual', gameId, { status: 'failed', logId, error });
    res.status(422).json({ ok: false, status: 'failed', error });
  }
});

// Recent fetch history
r.get('/:gameId/history', can('results.fetch.read'), async (req, res) => {
  const gameId = Number(req.params.gameId);
  if (!Number.isSafeInteger(gameId) || gameId < 1) throw badRequest('Invalid game ID');
  const logs = await collection('result_fetch_logs')
    .find({ gameId }).sort({ createdAt: -1 }).limit(50).toArray();
  res.json({ items: logs.map((x: any) => ({
    id: x.id, status: x.status, value: x.value, error: x.error,
    createdAt: x.createdAt, startedAt: x.startedAt,
  })) });
});

export default r;
