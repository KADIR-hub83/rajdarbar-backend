import { collection, nextId } from '../db/mongo.js';
import { fetchJson, pathValue } from '../routes/admin/results-fetch.js';

const INTERVAL_MS = 60_000;
const lastAttempt = new Map<number, number>();
let running = false;

function safeError(err: any): string {
  return String(err?.message ?? 'Automatic fetch failed')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .slice(0, 250);
}

async function fetchOne(cfg: any) {
  const gameId = Number(cfg.gameId);
  const [game] = await collection('games')
    .find({ id: gameId, deletedAt: null })
    .limit(1)
    .toArray();

  if (!game) return;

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

    const now = new Date();

    await collection('result_fetch_logs').insertOne({
      id: logId,
      gameId,
      status: 'success',
      value,
      error: null,
      startedAt,
      createdAt: now,
      automatic: true,
      adminId: null,
    });

    await collection('result_fetch_current').updateOne(
      { gameId },
      {
        $set: {
          gameId,
          value,
          source: 'external',
          fetchedAt: now,
          fetchLogId: logId,
          updatedAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err: any) {
    const error = safeError(err);
    await collection('result_fetch_logs').insertOne({
      id: logId,
      gameId,
      status: 'failed',
      value: null,
      error,
      startedAt,
      createdAt: new Date(),
      automatic: true,
      adminId: null,
    });
    console.error(`[result-fetch] Game ${gameId} failed: ${error}`);
  }
}

async function tick() {
  if (running) return;
  running = true;

  try {
    const configs = await collection('result_fetch_configs')
      .find({ enabled: true, url: { $ne: '' } })
      .toArray();

    const now = Date.now();

    for (const cfg of configs) {
      const gameId = Number(cfg.gameId);
      const last = lastAttempt.get(gameId) ?? 0;

      // At most one automatic attempt per game per minute.
      if (now - last < INTERVAL_MS) continue;

      lastAttempt.set(gameId, now);
      await fetchOne(cfg);
    }
  } catch (err: any) {
    console.error('[result-fetch] Scheduler error:', safeError(err));
  } finally {
    running = false;
  }
}

export function startResultFetchScheduler() {
  // Start the timer without an immediate request; first check occurs after 60s.
  const timer = setInterval(() => {
    void tick();
  }, INTERVAL_MS);

  timer.unref?.();
  console.log('[result-fetch] Automatic polling enabled (60-second interval).');
}
