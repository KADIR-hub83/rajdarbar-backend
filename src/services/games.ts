import crypto from 'node:crypto';
import { z } from 'zod';
import { collection, nextId, withMongoTransaction, isMongoDuplicateKey } from '../db/mongo.js';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors.js';
import { emitActivity } from '../lib/events.js';
import { sha256 } from '../lib/crypto.js';
import { applyPoints } from './points.js';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const GameConfig = z.object({
  number_min: z.number().int().min(0).default(0),
  number_max: z.number().int().max(999).default(9),
  stake_min: z.number().int().min(1).default(1),
  stake_max: z.number().int().max(100000).default(100),
  exact_multiplier: z.number().min(1).max(1000).optional(),
  parity_multiplier: z.number().min(1).max(10).default(2),
  round_minutes: z.number().int().min(5).max(1440).default(60),
  max_predictions_per_round: z.number().int().min(1).max(50).default(5),
  window_start: hhmm.optional(),
  window_end: hhmm.optional(),
}).refine((c) => c.number_max > c.number_min, {
  message: 'number_max must be greater than number_min',
}).refine((c) => c.stake_max >= c.stake_min, {
  message: 'stake_max must be >= stake_min',
}).refine((c) => (c.window_start === undefined) === (c.window_end === undefined), {
  message: 'Set both window_start and window_end, or neither',
});

export type GameConfigT = z.infer<typeof GameConfig>;

export const withDefaults = (raw: unknown): GameConfigT => {
  const c = GameConfig.parse(raw ?? {});
  return {
    ...c,
    exact_multiplier: c.exact_multiplier ?? c.number_max - c.number_min + 1,
  };
};

export const FAIRNESS = {
  commitment: 'sha256(seed) is published when the round opens.',
  reveal: 'The seed is revealed when the round is settled; verify sha256(seed) equals the commitment.',
  result: 'result = number_min + (BigInt("0x" + sha256(seed + ":result")) mod (number_max - number_min + 1))',
  note: 'Administrators cannot choose or change a result. Virtual points have no cash value and cannot be withdrawn.',
};

export const deriveResult = (seed: string, min: number, max: number) =>
  min + Number(BigInt('0x' + sha256(seed + ':result')) % BigInt(max - min + 1));

export function payoutFor(type: string, stake: number, cfg: GameConfigT) {
  return Math.floor(stake * (type === 'exact' ? cfg.exact_multiplier! : cfg.parity_multiplier));
}

export function isWin(type: string, choice: string, result: number) {
  return type === 'exact'
    ? Number(choice) === result
    : choice === (result % 2 === 0 ? 'even' : 'odd');
}

const inWindow = (cfg: GameConfigT, now = new Date()) => {
  if (!cfg.window_start || !cfg.window_end) return true;

  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  const [sh, sm] = cfg.window_start.split(':').map(Number);
  const [eh, em] = cfg.window_end.split(':').map(Number);
  const s = sh * 60 + sm;
  const e = eh * 60 + em;

  return s <= e ? m >= s && m < e : m >= s || m < e;
};

/** Creates a round if this active game currently has no open round. */
export async function openRoundIfNeeded(gameId: number) {
  const g = await collection('games').findOne({
    id: gameId,
    status: 'active',
    deletedAt: null,
  });

  if (!g) return null;

  const cfg = withDefaults(g.config);
  if (!inWindow(cfg)) return null;

  const interval = cfg.round_minutes * 60_000;
  let closes = Math.ceil(Date.now() / interval) * interval;

  if (closes - Date.now() < 60_000) closes += interval;

  const now = new Date();
  const seed = crypto.randomBytes(32).toString('hex');

  const round = {
    id: await nextId('game_rounds'),
    gameId,
    status: 'open' as const,
    opensAt: now,
    closesAt: new Date(closes),
    commitment: sha256(seed),
    seed,
    resultNumber: null,
    settledAt: null,
    cancelReason: null,
    createdAt: now,
  };

  try {
    await collection('game_rounds').insertOne(round);
    return { id: round.id };
  } catch (error) {
    if (isMongoDuplicateKey(error)) return null;
    throw error;
  }
}

/** Creates result notifications for users whose result notifications are enabled. */
async function notifyResults(roundId: number, gameName: string, result: number) {
  const predictions = await collection('predictions')
    .find({ roundId })
    .toArray();

  if (!predictions.length) return;

  const results = await collection('prediction_results')
    .find({ predictionId: { $in: predictions.map((p) => p.id) } })
    .toArray();

  const resultByPrediction = new Map(results.map((r) => [r.predictionId, r]));
  const userIds = [...new Set(predictions.map((p) => p.userId))];

  const profiles = await collection('user_profiles')
    .find({ userId: { $in: userIds } })
    .toArray();

  const profileByUser = new Map(profiles.map((p) => [p.userId, p]));

  for (const p of predictions) {
    const r = resultByPrediction.get(p.id);
    const profile = profileByUser.get(p.userId);

    if (!r) continue;

    const enabled = profile?.preferences?.notifications?.results ?? true;
    if (!enabled) continue;

    let body: string;

    if (r.outcome === 'won') {
      body = `You won ${r.pointsAwarded} virtual points. Winning number: ${result}`;
    } else if (r.outcome === 'lost') {
      body = `Winning number was ${result}. Better luck next round.`;
    } else {
      body = `Your stake of ${p.pointsStaked} points was returned.`;
    }

    await collection('notifications').insertOne({
      id: await nextId('notifications'),
      userId: p.userId,
      type: 'result',
      title: `Results: ${gameName}`,
      body,
      createdBy: null,
      expiresAt: null,
      createdAt: new Date(),
      deletedAt: null,
    });
  }
}

/** Settles an open round atomically; repeat calls are safe. */
export async function settleRound(
  roundId: number,
  opts: { onlyIfDue?: boolean } = {},
) {
  const settlement = await withMongoTransaction(async (session) => {
    const r = await collection('game_rounds').findOne(
      { id: roundId },
      { session },
    );

    if (!r) throw notFound('Round not found');
    if (r.status !== 'open') {
      return { settled: false as const, status: r.status };
    }

    if (opts.onlyIfDue && new Date(r.closesAt) > new Date()) {
      return { settled: false as const, status: 'open' };
    }

    const g = await collection('games').findOne(
      { id: r.gameId },
      { session },
    );

    if (!g) throw notFound('Game not found');

    const cfg = withDefaults(g.config);
    const result = deriveResult(r.seed, cfg.number_min, cfg.number_max);

    // Conditional transition prevents two concurrent settlers from settling it.
    const transition = await collection('game_rounds').updateOne(
      { id: roundId, status: 'open' },
      {
        $set: {
          status: 'settled',
          resultNumber: result,
          settledAt: new Date(),
        },
      },
      { session },
    );

    if (!transition.modifiedCount) {
      return { settled: false as const, status: 'settled' };
    }

    const preds = await collection('predictions')
      .find({ roundId, status: 'pending' }, { session })
      .sort({ id: 1 })
      .toArray();

    let paid = 0;

    for (const p of preds) {
      const won = isWin(p.type, p.choice, result);
      let ledgerId: number | null = null;
      let awarded = 0;

      if (won) {
        awarded = payoutFor(p.type, p.pointsStaked, cfg);

        const ledger = await applyPoints(session, {
          userId: p.userId,
          kind: 'game_win',
          amount: awarded,
          refType: 'prediction',
          refId: p.id,
        });

        ledgerId = ledger.id;
        paid += awarded;
      }

      await collection('prediction_results').insertOne({
        id: await nextId('prediction_results'),
        predictionId: p.id,
        outcome: won ? 'won' : 'lost',
        resultNumber: result,
        pointsAwarded: awarded,
        ledgerId,
        createdAt: new Date(),
      }, { session });

      await collection('predictions').updateOne(
        { id: p.id, status: 'pending' },
        { $set: { status: 'completed' } },
        { session },
      );
    }

    return {
      settled: true as const,
      status: 'settled',
      result,
      predictions: preds.length,
      pointsPaid: paid,
      gameName: g.name,
    };
  });

  if (settlement.settled) {
    await notifyResults(roundId, settlement.gameName, settlement.result);
    emitActivity('round.settled');

    return {
      settled: true as const,
      status: 'settled',
      result: settlement.result,
      predictions: settlement.predictions,
      pointsPaid: settlement.pointsPaid,
    };
  }

  return settlement;
}

/** Cancels an open round and refunds pending stakes atomically. */
export async function cancelRound(roundId: number, reason: string) {
  const cancelled = await withMongoTransaction(async (session) => {
    const r = await collection('game_rounds').findOne(
      { id: roundId },
      { session },
    );

    if (!r) throw notFound('Round not found');
    if (r.status !== 'open') {
      throw conflict(`Round is already ${r.status}`, 'ROUND_CLOSED');
    }

    const transition = await collection('game_rounds').updateOne(
      { id: roundId, status: 'open' },
      {
        $set: {
          status: 'cancelled',
          cancelReason: reason,
          settledAt: new Date(),
        },
      },
      { session },
    );

    if (!transition.modifiedCount) {
      throw conflict('Round is already closed', 'ROUND_CLOSED');
    }

    const preds = await collection('predictions')
      .find({ roundId, status: 'pending' }, { session })
      .sort({ id: 1 })
      .toArray();

    for (const p of preds) {
      const ledger = await applyPoints(session, {
        userId: p.userId,
        kind: 'stake_refund',
        amount: p.pointsStaked,
        refType: 'prediction',
        refId: p.id,
        reason,
      });

      await collection('prediction_results').insertOne({
        id: await nextId('prediction_results'),
        predictionId: p.id,
        outcome: 'refunded',
        resultNumber: null,
        pointsAwarded: p.pointsStaked,
        ledgerId: ledger.id,
        createdAt: new Date(),
      }, { session });

      await collection('predictions').updateOne(
        { id: p.id, status: 'pending' },
        { $set: { status: 'cancelled' } },
        { session },
      );
    }

    const game = await collection('games').findOne(
      { id: r.gameId },
      { session },
    );

    return {
      cancelled: true,
      refunded: preds.length,
      gameName: game?.name ?? 'Game',
    };
  });

  await notifyResults(roundId, cancelled.gameName, 0);
  emitActivity('round.cancelled');

  return {
    cancelled: cancelled.cancelled,
    refunded: cancelled.refunded,
  };
}

/** Places a prediction and debits its stake in one transaction. */
export async function placePrediction(
  userId: number,
  gameId: number,
  input: { type: 'exact' | 'parity'; choice: string; points: number },
) {
  return withMongoTransaction(async (session) => {
    const g = await collection('games').findOne(
      { id: gameId, deletedAt: null },
      { session },
    );

    if (!g) throw notFound('Game not found');

    if (g.status !== 'active') {
      throw conflict(
        'This game is not accepting predictions right now',
        'GAME_NOT_ACTIVE',
      );
    }

    const cfg = withDefaults(g.config);

    const round = await collection('game_rounds').findOne(
      { gameId, status: 'open' },
      { session },
    );

    if (!round || new Date(round.closesAt) <= new Date()) {
      throw conflict('No open round — the next one starts soon', 'NO_OPEN_ROUND');
    }

    if (input.type === 'exact') {
      const n = Number(input.choice);

      if (
        !/^\d+$/.test(input.choice) ||
        n < cfg.number_min ||
        n > cfg.number_max
      ) {
        throw badRequest(
          `Choose a number between ${cfg.number_min} and ${cfg.number_max}`,
          'INVALID_CHOICE',
        );
      }
    } else if (!['odd', 'even'].includes(input.choice)) {
      throw badRequest('Choose odd or even', 'INVALID_CHOICE');
    }

    if (input.points < cfg.stake_min || input.points > cfg.stake_max) {
      throw badRequest(
        `Points must be between ${cfg.stake_min} and ${cfg.stake_max}`,
        'INVALID_STAKE',
      );
    }

    // Serialize same-user prediction count checks through the wallet document.
    const walletLock = await collection('wallets').updateOne(
      { userId },
      { $inc: { predictionLockVersion: 1 } },
      { session },
    );

    if (!walletLock.matchedCount) {
      throw new HttpError(404, 'NO_ACCOUNT', 'Points account not found');
    }

    const count = await collection('predictions').countDocuments(
      { userId, roundId: round.id },
      { session },
    );

    if (count >= cfg.max_predictions_per_round) {
      throw conflict(
        `Limit of ${cfg.max_predictions_per_round} predictions per round reached`,
        'ROUND_LIMIT',
      );
    }

    const prediction = {
      id: await nextId('predictions'),
      userId,
      gameId,
      roundId: round.id,
      type: input.type,
      choice: input.choice,
      pointsStaked: input.points,
      status: 'pending' as const,
      createdAt: new Date(),
    };

    await collection('predictions').insertOne(prediction, { session });

    await applyPoints(session, {
      userId,
      kind: 'game_stake',
      amount: -input.points,
      refType: 'prediction',
      refId: prediction.id,
    });

    emitActivity('prediction');

    return prediction;
  });
}

/** Background worker: settles due rounds and opens missing rounds for active games. */
export async function schedulerTick() {
  const due = await collection('game_rounds')
    .find({ status: 'open', closesAt: { $lte: new Date() } })
    .sort({ closesAt: 1 })
    .limit(50)
    .toArray();

  for (const r of due) {
    try {
      await settleRound(r.id, { onlyIfDue: true });
    } catch (error) {
      console.error('[scheduler] settle failed', r.id, error);
    }
  }

  const games = await collection('games')
    .find({ status: 'active', deletedAt: null })
    .project({ id: 1 })
    .toArray();

  for (const g of games) {
    try {
      await openRoundIfNeeded(g.id);
    } catch (error) {
      console.error('[scheduler] open failed', g.id, error);
    }
  }
}

let timer: NodeJS.Timeout | undefined;

export const startScheduler = (ms = 10_000) => {
  if (timer) return;

  timer = setInterval(() => {
    schedulerTick().catch((error) => console.error('[scheduler]', error));
  }, ms);

  timer.unref();
};

export const stopScheduler = () => {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
};
