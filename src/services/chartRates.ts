import { collection, nextId, withMongoTransaction } from '../db/mongo.js';
import { cached, invalidate } from '../lib/cache.js';
import { emitActivity } from '../lib/events.js';
import { publishRealtime } from '../lib/realtime.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';

export const CACHE_KEY = 'chart-rates:public:v1';
const CACHE_TTL_SECONDS = 300; // invalidated on every publish, TTL is only a safety net

export type RateGroup = 'single' | 'jodi' | 'panna' | 'sangam';

/** Seeded ONCE into MongoDB on first start. After that the database is the only source of truth. */
const SEED = [
  { key: 'single_open',  label: 'Single Ratio Open',  group: 'single', stake: 10, reward: 95,     core: true },
  { key: 'single_close', label: 'Single Ratio Close', group: 'single', stake: 10, reward: 95,     core: true },
  { key: 'jodi',         label: 'Jodi Ratio',         group: 'jodi',   stake: 10, reward: 950,    core: true },
  { key: 'single_panna', label: 'Single Panna',       group: 'panna',  stake: 10, reward: 1400,   core: true },
  { key: 'double_panna', label: 'Double Panna',       group: 'panna',  stake: 10, reward: 2800,   core: true },
  { key: 'triple_panna', label: 'Triple Panna',       group: 'panna',  stake: 10, reward: 7000,   core: true },
  { key: 'half_sangam',  label: 'Half Sangam',        group: 'sangam', stake: 10, reward: 10000,  core: true },
  { key: 'full_sangam',  label: 'Full Sangam',        group: 'sangam', stake: 10, reward: 100000, core: true },
] as const;

export const KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;
export const MAX_STAKE = 1_000_000;
export const MAX_REWARD = 100_000_000;

export interface RateInput {
  key: string;
  label: string;
  group: RateGroup;
  stake: number;
  reward: number;
  enabled: boolean;
  sortOrder: number;
}

export async function ensureChartRateDefaults(): Promise<void> {
  const col = collection('chart_rates');
  const now = new Date();
  // $setOnInsert -> safe to run on every start and from several instances at once
  await Promise.all(SEED.map(async (s, i) => col.updateOne(
    { key: s.key },
    { $setOnInsert: { ...s, enabled: true, sortOrder: i + 1, createdAt: now, updatedAt: now, updatedBy: null } },
    { upsert: true },
  )));
  await collection('chart_rate_meta').updateOne(
    { _id: 'state' as any },
    { $setOnInsert: { version: 0, updatedAt: now, updatedBy: null } },
    { upsert: true },
  );
}

const rowView = (d: any) => ({
  key: d.key, label: d.label, group: d.group as RateGroup,
  stake: d.stake, reward: d.reward, enabled: !!d.enabled, sortOrder: d.sortOrder ?? 0, core: !!d.core,
});

/** Public payload: enabled categories only, nothing about admins. Served from the shared cache. */
export function getPublishedRates() {
  return cached(CACHE_KEY, CACHE_TTL_SECONDS, async () => {
    const [docs, meta] = await Promise.all([
      collection('chart_rates').find({ enabled: true }, { projection: { _id: 0 } }).sort({ sortOrder: 1, key: 1 }).toArray(),
      collection('chart_rate_meta').findOne({ _id: 'state' as any }),
    ]);
    return {
      version: (meta as any)?.version ?? 0,
      updatedAt: (meta as any)?.updatedAt ?? null,
      items: docs.map(rowView),
      note: 'Virtual points only. No cash value.',
    };
  });
}

export async function getAdminRates() {
  const [docs, meta] = await Promise.all([
    collection('chart_rates').find({}, { projection: { _id: 0 } }).sort({ sortOrder: 1, key: 1 }).toArray(),
    collection('chart_rate_meta').findOne({ _id: 'state' as any }),
  ]);
  return { version: (meta as any)?.version ?? 0, updatedAt: (meta as any)?.updatedAt ?? null, items: docs.map(rowView) };
}

function validate(items: RateInput[]) {
  const seen = new Set<string>();
  for (const r of items) {
    if (!KEY_RE.test(r.key)) throw badRequest(`Invalid key "${r.key}"`, 'INVALID_KEY');
    if (seen.has(r.key)) throw badRequest(`Duplicate key "${r.key}"`, 'DUPLICATE_KEY');
    seen.add(r.key);
    if (!Number.isInteger(r.stake) || r.stake < 1 || r.stake > MAX_STAKE) throw badRequest(`${r.label}: base points must be 1–${MAX_STAKE}`, 'INVALID_RATE');
    if (!Number.isInteger(r.reward) || r.reward < 1 || r.reward > MAX_REWARD) throw badRequest(`${r.label}: reward must be 1–${MAX_REWARD}`, 'INVALID_RATE');
  }
  if (!items.some((r) => r.enabled)) throw badRequest('At least one category must stay enabled', 'NO_ENABLED');
}

/**
 * Publish a new set of rates. Optimistic concurrency via expectedVersion so two admins
 * can never silently overwrite each other. History row + rates + version are written in ONE transaction.
 */
export async function publishRates(adminId: number, items: RateInput[], expectedVersion: number, note?: string) {
  validate(items);
  const now = new Date();

  const version = await withMongoTransaction(async (s) => {
    const meta = await collection('chart_rate_meta').findOneAndUpdate(
      { _id: 'state' as any, version: expectedVersion },
      { $inc: { version: 1 }, $set: { updatedAt: now, updatedBy: adminId } },
      { returnDocument: 'after', session: s },
    );
    if (!meta) throw conflict('Rates were changed by someone else. Reload and try again.', 'VERSION_CONFLICT');

    const before = await collection('chart_rates').find({}, { session: s, projection: { _id: 0 } }).toArray();
    const beforeMap = new Map(before.map((b: any) => [b.key, b]));

    const changes: any[] = [];
    for (const r of items) {
      const old: any = beforeMap.get(r.key);
      const core = old?.core ?? false;
      if (!old || old.stake !== r.stake || old.reward !== r.reward || old.enabled !== r.enabled || old.label !== r.label || old.group !== r.group) {
        changes.push({
          key: r.key, label: r.label,
          from: old ? { stake: old.stake, reward: old.reward, enabled: old.enabled } : null,
          to: { stake: r.stake, reward: r.reward, enabled: r.enabled },
        });
      }
      await collection('chart_rates').updateOne(
        { key: r.key },
        {
          $set: { label: r.label, group: r.group, stake: r.stake, reward: r.reward, enabled: r.enabled, sortOrder: r.sortOrder, updatedAt: now, updatedBy: adminId },
          $setOnInsert: { core, createdAt: now },
        },
        { upsert: true, session: s },
      );
    }
    if (!changes.length) throw badRequest('No changes to publish', 'NO_CHANGES');

    await collection('chart_rate_history').insertOne({
      id: await nextId('chart_rate_history'), version: (meta as any).version, adminId, note: note?.trim() || null, changes, createdAt: now,
    }, { session: s });
    return (meta as any).version as number;
  });

  await afterChange(version);
  return version;
}

export async function deleteCustomCategory(adminId: number, key: string) {
  const doc: any = await collection('chart_rates').findOne({ key });
  if (!doc) throw notFound('Category not found');
  if (doc.core) throw badRequest('Core categories cannot be deleted. Disable them instead.', 'CORE_CATEGORY');
  const now = new Date();
  const version = await withMongoTransaction(async (s) => {
    const meta: any = await collection('chart_rate_meta').findOneAndUpdate(
      { _id: 'state' as any }, { $inc: { version: 1 }, $set: { updatedAt: now, updatedBy: adminId } }, { returnDocument: 'after', session: s });
    await collection('chart_rates').deleteOne({ key }, { session: s });
    await collection('chart_rate_history').insertOne({
      id: await nextId('chart_rate_history'), version: meta.version, adminId, note: `Deleted category ${key}`,
      changes: [{ key, label: doc.label, from: { stake: doc.stake, reward: doc.reward, enabled: doc.enabled }, to: null }], createdAt: now,
    }, { session: s });
    return meta.version as number;
  });
  await afterChange(version);
}

/** Order matters: drop the shared cache first, then rebuild it, then notify every instance + client. */
async function afterChange(version: number) {
  await invalidate(CACHE_KEY);
  const fresh = await getPublishedRates();
  emitActivity('chart_rates');
  await publishRealtime({ topic: 'chart_rates', payload: fresh });
  void version;
}