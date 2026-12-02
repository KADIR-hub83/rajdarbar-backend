import { Router } from 'express';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { collection, nextId } from '../../db/mongo.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { clientIp } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';

const r = Router();
const TIMEOUT = 7000;

const SOURCES = [
  { id: 'source-1', name: 'Source 1', url: 'https://dpbossss.com/' },
  { id: 'source-2', name: 'Source 2', url: 'https://sattamatkax.net/' },
  { id: 'source-3', name: 'Source 3', url: 'https://dpbosssattmatka.com/' },
  { id: 'source-4', name: 'Source 4', url: 'https://www.dpbossonline.com/' },
  { id: 'source-5', name: 'Source 5', url: 'https://mydpboss.com/' },
];

function publicIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const a = ip.split('.').map(Number);

    return !(
      a[0] === 0 ||
      a[0] === 10 ||
      a[0] === 127 ||
      (a[0] === 169 && a[1] === 254) ||
      (a[0] === 172 && a[1] >= 16 && a[1] <= 31) ||
      (a[0] === 192 && a[1] === 168) ||
      (a[0] === 100 && a[1] >= 64 && a[1] <= 127) ||
      a[0] >= 224
    );
  }

  if (isIP(ip) === 6) {
    const s = ip.toLowerCase();

    return (
      (s.startsWith('2') || s.startsWith('3')) &&
      !s.startsWith('2001:db8') &&
      !s.startsWith('2001:0db8')
    );
  }

  return false;
}

async function resolvePublic(host: string): Promise<string> {
  const records = await lookup(host, { all: true, verbatim: true });

  if (!records.length || records.some((x) => !publicIp(x.address))) {
    throw new Error('DNS blocked or invalid');
  }

  return records[0].address;
}

async function checkWebsite(urlString: string) {
  const url = new URL(urlString);
  const ip = await resolvePublic(url.hostname);
  const family = isIP(ip);
  const started = Date.now();

  return new Promise<{
    statusCode: number | null;
    responseTime: number;
    status: string;
    error: string | null;
  }>((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'RajDarbar-Source-Monitor/1.0',
          Accept: '*/*',
        },
        timeout: TIMEOUT,
        lookup: ((_host: string, _options: any, cb: any) =>
          cb(null, ip, family)) as any,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const responseTime = Date.now() - started;

        // Connectivity check only: do not read or parse website content.
        res.destroy();

        resolve({
          statusCode,
          responseTime,
          status:
            statusCode >= 200 && statusCode < 400
              ? 'online'
              : 'error',
          error:
            statusCode >= 200 && statusCode < 400
              ? null
              : `HTTP ${statusCode}`,
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error('Timeout')));
    req.on('error', (err: any) => {
      resolve({
        statusCode: null,
        responseTime: Date.now() - started,
        status: 'offline',
        error: err?.message === 'Timeout' ? 'Timeout' : 'Connection failed',
      });
    });

    req.end();
  });
}

async function audit(req: any, action: string, sourceId: string, details: object = {}) {
  await collection('admin_activity_logs').insertOne({
    id: await nextId('admin_activity_logs'),
    adminId: req.admin?.id ?? null,
    action,
    targetType: 'source-monitor',
    targetId: sourceId,
    details,
    ip: clientIp(req),
    createdAt: new Date(),
  });
}

async function sourceConfig(sourceId: string) {
  return collection('source_monitor_configs').findOne({ sourceId });
}

async function runCheck(req: any, source: typeof SOURCES[number]) {
  const startedAt = new Date();
  const logId = await nextId('source_monitor_logs');

  let result;

  try {
    result = await checkWebsite(source.url);
  } catch {
    result = {
      statusCode: null,
      responseTime: 0,
      status: 'error',
      error: 'DNS or monitoring error',
    };
  }

  const createdAt = new Date();

  const log = {
    id: logId,
    sourceId: source.id,
    status: result.status,
    statusCode: result.statusCode,
    responseTime: result.responseTime,
    error: result.error,
    startedAt,
    createdAt,
    adminId: req.admin?.id ?? null,
  };

  await collection('source_monitor_logs').insertOne(log);

  await collection('source_monitor_current').updateOne(
    { sourceId: source.id },
    {
      $set: {
        sourceId: source.id,
        status: result.status,
        statusCode: result.statusCode,
        responseTime: result.responseTime,
        error: result.error,
        checkedAt: createdAt,
        logId,
      },
    },
    { upsert: true }
  );

  await audit(req, 'source-monitor.check', source.id, {
    status: result.status,
    statusCode: result.statusCode,
  });

  return log;
}

// List all monitored sources
r.get('/', can('results.fetch.read'), async (_req, res) => {
  const [configs, currents] = await Promise.all([
    collection('source_monitor_configs').find({}).toArray(),
    collection('source_monitor_current').find({}).toArray(),
  ]);

  const configMap = new Map(configs.map((x: any) => [x.sourceId, x]));
  const currentMap = new Map(currents.map((x: any) => [x.sourceId, x]));

  res.json({
    items: SOURCES.map((source) => {
      const config: any = configMap.get(source.id) ?? {};
      const current: any = currentMap.get(source.id) ?? {};

      return {
        ...source,
        enabled: config.enabled ?? true,
        status: current.status ?? 'pending',
        statusCode: current.statusCode ?? null,
        responseTime: current.responseTime ?? null,
        error: current.error ?? null,
        checkedAt: current.checkedAt ?? null,
      };
    }),
  });
});

// Enable or disable monitoring
r.patch('/:sourceId', can('results.fetch.write'), async (req, res) => {
  const source = SOURCES.find((x) => x.id === req.params.sourceId);
  if (!source) throw notFound('Source not found');

  if (typeof req.body?.enabled !== 'boolean') {
    throw badRequest('enabled must be a boolean');
  }

  await collection('source_monitor_configs').updateOne(
    { sourceId: source.id },
    {
      $set: {
        sourceId: source.id,
        enabled: req.body.enabled,
        updatedAt: new Date(),
        updatedBy: req.admin?.id ?? null,
      },
    },
    { upsert: true }
  );

  await audit(req, 'source-monitor.config', source.id, {
    enabled: req.body.enabled,
  });

  res.json({ ok: true });
});

// Check one website now
r.post('/:sourceId/check', can('results.fetch.write'), async (req, res) => {
  const source = SOURCES.find((x) => x.id === req.params.sourceId);
  if (!source) throw notFound('Source not found');

  const result = await runCheck(req, source);
  res.json({ ok: true, item: result });
});

// Monitoring history
r.get('/:sourceId/history', can('results.fetch.read'), async (req, res) => {
  const source = SOURCES.find((x) => x.id === req.params.sourceId);
  if (!source) throw notFound('Source not found');

  const logs = await collection('source_monitor_logs')
    .find({ sourceId: source.id })
    .sort({ createdAt: -1 })
    .limit(50)
    .toArray();

  res.json({ items: logs });
});

export default r;
