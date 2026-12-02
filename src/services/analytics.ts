import { z } from 'zod';
import { env } from '../config/env.js';
import { collection } from '../db/mongo.js';
import { cached } from '../lib/cache.js';
import { badRequest } from '../lib/errors.js';

const validTz = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const shift = (day: string, n: number) => {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
};

export const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());

function zonedMidnight(day: string, tz: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  const target = Date.UTC(y, m - 1, d);
  let guess = target;

  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(guess));

    const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
    const localAsUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    guess += target - localAsUTC;
  }

  return new Date(guess);
}

function dayBounds(day: string, tz: string) {
  return {
    start: zonedMidnight(day, tz),
    end: zonedMidnight(shift(day, 1), tz),
  };
}

function dateSeries(from: string, to: string) {
  const out: string[] = [];
  for (let d = from; d <= to; d = shift(d, 1)) out.push(d);
  return out;
}

export const RangeQ = z.object({
  range: z.enum(['today', 'yesterday', '7d', '30d', 'custom']).default('7d'),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tz: z.string().default(env.APP_TIMEZONE),
});

export function resolveRange(input: z.infer<typeof RangeQ>, wide = false) {
  if (!validTz(input.tz)) throw badRequest('Unknown timezone', 'BAD_TZ');
  const today = todayIn(input.tz);
  let from = today, to = today;

  if (input.range === 'yesterday') from = to = shift(today, -1);
  else if (input.range === '7d') from = shift(today, -6);
  else if (input.range === '30d') from = shift(today, -29);
  else if (input.range === 'custom') {
    if (!input.from || !input.to) throw badRequest('Custom range needs from and to', 'RANGE_REQUIRED');
    from = input.from;
    to = input.to;
  }

  if (from > to) throw badRequest('from must not be after to', 'BAD_RANGE');
  if (!wide && (Date.parse(to) - Date.parse(from)) / 86400000 > 366)
    throw badRequest('Range cannot exceed 366 days', 'RANGE_TOO_LARGE');

  return { from, to, tz: input.tz, today };
}

/**
 * SQL range helper retained for legacy reports.ts compatibility.
 * MongoDB analytics itself does not use this helper.
 */
export const inRange = (col: string) =>
  `${col} >= ($1::date)::timestamp AT TIME ZONE $3 AND ${col} < ($2::date + 1)::timestamp AT TIME ZONE $3`;

const GRANT = ['signup_bonus', 'promo', 'coupon', 'admin_award'];

async function count(collectionName: string, filter: Record<string, unknown> = {}) {
  return collection(collectionName).countDocuments(filter);
}

async function sumAmounts(
  filter: Record<string, unknown>,
  negativeOnly = false,
) {
  const result = await collection('virtual_points_ledger').aggregate([
    { $match: filter },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]).toArray();
  const value = Number(result[0]?.total ?? 0);
  return negativeOnly ? -value : value;
}

export async function overview(tz = env.APP_TIMEZONE) {
  if (!validTz(tz)) throw badRequest('Unknown timezone', 'BAD_TZ');

  return cached(`analytics:overview:${tz}`, 5, async () => {
    const today = todayIn(tz);
    const { start, end } = dayBounds(today, tz);
    const todayFilter = { createdAt: { $gte: start, $lt: end } };

    const [
      totalUsers,
      newUsersToday,
      activeUsersToday,
      totalActiveUsers,
      activityToday,
      pointsIssuedToday,
      pointsUsedToday,
      pointsAwardedToday,
      totalPredictions,
      successfulPredictions,
      failedPredictions,
      pendingPredictions,
      totalPointsIssued,
      totalPointsUsed,
      openTickets,
    ] = await Promise.all([
      count('users', { deletedAt: null }),
      count('users', { deletedAt: null, ...todayFilter }),
      count('user_activity_days', { day: today }),
      count('users', { status: 'active', deletedAt: null }),
      count('predictions', todayFilter),
      sumAmounts({ kind: { $in: GRANT }, ...todayFilter }),
      sumAmounts({ kind: 'game_stake', ...todayFilter }, true),
      sumAmounts({ kind: 'game_win', ...todayFilter }),
      count('predictions'),
      count('prediction_results', { outcome: 'won' }),
      count('prediction_results', { outcome: 'lost' }),
      count('predictions', { status: 'pending' }),
      sumAmounts({ kind: { $in: GRANT } }),
      sumAmounts({ kind: 'game_stake' }, true),
      count('support_tickets', { status: { $in: ['open', 'pending'] } }),
    ]);

    return {
      total_users: totalUsers,
      new_users_today: newUsersToday,
      active_users_today: activeUsersToday,
      total_active_users: totalActiveUsers,
      activity_today: activityToday,
      points_issued_today: pointsIssuedToday,
      points_used_today: pointsUsedToday,
      points_awarded_today: pointsAwardedToday,
      total_predictions: totalPredictions,
      successful_predictions: successfulPredictions,
      failed_predictions: failedPredictions,
      pending_predictions: pendingPredictions,
      total_points_issued: totalPointsIssued,
      total_points_used: totalPointsUsed,
      open_tickets: openTickets,
      generatedAt: new Date().toISOString(),
      timezone: tz,
    };
  });
}

export async function charts(input: z.infer<typeof RangeQ>) {
  const { from, to, tz } = resolveRange(input);
  return cached(`analytics:charts:${from}:${to}:${tz}`, 15, async () => {
    const days = dateSeries(from, to);
    const { start } = dayBounds(from, tz);
    const { end } = dayBounds(to, tz);
    const dateFormat = '%Y-%m-%d';

    const [
      registrationAgg,
      predictionAgg,
      ledgerIssuedAgg,
      ledgerUsedAgg,
      growthAgg,
      gameAgg,
      weeklyAgg,
      monthlyAgg,
    ] = await Promise.all([
      collection('users').aggregate([
        { $match: { deletedAt: null, createdAt: { $gte: start, $lt: end } } },
        { $group: { _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: tz } }, value: { $sum: 1 } } },
      ]).toArray(),

      collection('predictions').aggregate([
        { $match: { createdAt: { $gte: start, $lt: end } } },
        { $lookup: { from: 'prediction_results', localField: 'id', foreignField: 'predictionId', as: 'results' } },
        { $group: {
          _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: tz } },
          total: { $sum: 1 },
          won: { $sum: { $size: { $filter: { input: '$results', as: 'r', cond: { $eq: ['$$r.outcome', 'won'] } } } } },
          lost: { $sum: { $size: { $filter: { input: '$results', as: 'r', cond: { $eq: ['$$r.outcome', 'lost'] } } } } },
        } },
      ]).toArray(),

      collection('virtual_points_ledger').aggregate([
        { $match: { kind: { $in: GRANT }, createdAt: { $gte: start, $lt: end } } },
        { $group: { _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: tz } }, value: { $sum: '$amount' } } },
      ]).toArray(),

      collection('virtual_points_ledger').aggregate([
        { $match: { kind: 'game_stake', createdAt: { $gte: start, $lt: end } } },
        { $group: { _id: { $dateToString: { format: dateFormat, date: '$createdAt', timezone: tz } }, value: { $sum: '$amount' } } },
      ]).toArray(),

      collection('users').aggregate([
        { $match: { deletedAt: null, createdAt: { $lt: end } } },
        { $group: { _id: null, value: { $sum: 1 } } },
      ]).toArray(),

      collection('games').aggregate([
        { $match: { deletedAt: null } },
        { $lookup: {
          from: 'predictions',
          let: { gameId: '$id' },
          pipeline: [
            { $match: { $expr: { $and: [
              { $eq: ['$gameId', '$$gameId'] },
              { $gte: ['$createdAt', start] },
              { $lt: ['$createdAt', end] },
            ] } } },
            { $group: { _id: null, predictions: { $sum: 1 }, players: { $addToSet: '$userId' }, points_staked: { $sum: '$pointsStaked' } } },
          ],
          as: 'stats',
        } },
        { $project: {
          game_id: '$id',
          name: 1,
          predictions: { $ifNull: [{ $arrayElemAt: ['$stats.predictions', 0] }, 0] },
          players: { $size: { $ifNull: [{ $arrayElemAt: ['$stats.players', 0] }, []] } },
          points_staked: { $ifNull: [{ $arrayElemAt: ['$stats.points_staked', 0] }, 0] },
        } },
        { $sort: { predictions: -1, name: 1 } },
      ]).toArray(),

      collection('user_activity_days').aggregate([
        { $match: { day: { $gte: from, $lte: to } } },
        { $group: { _id: { $dateToString: { format: '%G-%V', date: { $dateFromString: { dateString: '$day' } } } }, users: { $addToSet: '$userId' } } },
        { $project: { value: { $size: '$users' } } },
        { $sort: { _id: 1 } },
      ]).toArray(),

      collection('user_activity_days').aggregate([
        { $match: { day: { $gte: from.slice(0, 7) + '-01', $lte: to } } },
        { $group: { _id: { $substr: ['$day', 0, 7] }, users: { $addToSet: '$userId' } } },
        { $project: { value: { $size: '$users' } } },
        { $sort: { _id: 1 } },
      ]).toArray(),
    ]);

    const mapValues = (items: any[]) => new Map(items.map(x => [x._id, Number(x.value ?? 0)]));
    const regMap = mapValues(registrationAgg);
    const predMap = new Map(predictionAgg.map(x => [x._id, x]));
    const issuedMap = mapValues(ledgerIssuedAgg);
    const usedMap = mapValues(ledgerUsedAgg);

    const dailyRegistrations = days.map(date => ({ date, value: regMap.get(date) ?? 0 }));

    let running = Number(growthAgg[0]?.value ?? 0);
    const userGrowth = days.map(date => {
      const n = regMap.get(date) ?? 0;
      running = date === from ? running : running;
      return { date, value: running };
    });

    // Cumulative user counts at the end of each day in the selected range.
    const growthDates = days.map(day => dayBounds(day, tz).end);
    const growthCounts = await Promise.all(growthDates.map(bound =>
      count('users', { deletedAt: null, createdAt: { $lt: bound } })
    ));
    const finalUserGrowth = days.map((date, i) => ({ date, value: growthCounts[i] }));

    const dailyPredictions = days.map(date => {
      const row = predMap.get(date);
      return { date, total: Number(row?.total ?? 0), won: Number(row?.won ?? 0), lost: Number(row?.lost ?? 0) };
    });

    const pointsIssued = days.map(date => ({ date, value: issuedMap.get(date) ?? 0 }));
    const pointsUsed = days.map(date => ({ date, value: -(usedMap.get(date) ?? 0) }));

    const weeklyActiveUsers = weeklyAgg.map(x => ({ week_start: x._id, value: Number(x.value ?? 0) }));
    const monthlyActiveUsers = monthlyAgg.map(x => ({ month_start: x._id, value: Number(x.value ?? 0) }));

    return {
      range: { from, to, tz },
      dailyRegistrations,
      userGrowth: finalUserGrowth,
      dailyPredictions,
      gameActivity: gameAgg.map(x => ({
        game_id: x.game_id,
        name: x.name,
        predictions: Number(x.predictions ?? 0),
        players: Number(x.players ?? 0),
        points_staked: Number(x.points_staked ?? 0),
      })),
      pointsIssued,
      pointsUsed,
      weeklyActiveUsers,
      monthlyActiveUsers,
    };
  });
}

export async function todayCards(tz = env.APP_TIMEZONE) {
  if (!validTz(tz)) throw badRequest('Unknown timezone', 'BAD_TZ');

  return cached(`analytics:today:${tz}`, 5, async () => {
    const today = todayIn(tz);
    const { start, end } = dayBounds(today, tz);

    const [activityAgg, registrationsAgg, overviewData] = await Promise.all([
      collection('login_history').aggregate([
        { $match: { success: true, userId: { $ne: null }, createdAt: { $gte: start, $lt: end } } },
        { $group: { _id: { hour: { $hour: { date: '$createdAt', timezone: tz } }, userId: '$userId' } } },
        { $group: { _id: '$_id.hour', value: { $sum: 1 } } },
      ]).toArray(),

      collection('users').aggregate([
        { $match: { deletedAt: null, createdAt: { $gte: start, $lt: end } } },
        { $group: { _id: { $hour: { date: '$createdAt', timezone: tz } }, value: { $sum: 1 } } },
      ]).toArray(),

      overview(tz),
    ]);

    // Include prediction activity as well as successful user logins.
    const predictionHours = await collection('predictions').aggregate([
      { $match: { createdAt: { $gte: start, $lt: end } } },
      { $group: { _id: { hour: { $hour: { date: '$createdAt', timezone: tz } }, userId: '$userId' } } },
    ]).toArray();

    const activeByHour = new Map<number, Set<number>>();
    for (const row of [...activityAgg, ...predictionHours]) {
      const hour = Number(row._id.hour);
      if (!activeByHour.has(hour)) activeByHour.set(hour, new Set());
      activeByHour.get(hour)!.add(Number(row.userId));
    }

    const regMap = new Map(registrationsAgg.map(x => [Number(x._id), Number(x.value)]));
    const activity = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      value: activeByHour.get(hour)?.size ?? 0,
    }));
    const regs = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      value: regMap.get(hour) ?? 0,
    }));

    return {
      userActivity: { total: overviewData.active_users_today, byHour: activity },
      newRegistrations: { total: overviewData.new_users_today, byHour: regs },
    };
  });
}
