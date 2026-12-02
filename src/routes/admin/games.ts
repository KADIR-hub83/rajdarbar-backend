import { Router } from 'express';
import { z } from 'zod';
import { collection, nextId } from '../../db/mongo.js';
import { conflict, notFound } from '../../lib/errors.js';
import { clientIp, idParam, offsetOf, paged, pageQ, plainText } from '../../lib/http.js';
import { can } from '../../middleware/auth.js';
import {
  cancelRound,
  GameConfig,
  openRoundIfNeeded,
  settleRound,
  withDefaults,
  FAIRNESS,
} from '../../services/games.js';

const r = Router();
const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'game';

async function auditMongo(req: any, action: string, target?: { type: string; id: string | number }, details: object = {}) {
  await collection('admin_activity_logs').insertOne({
    id: await nextId('admin_activity_logs'),
    adminId: req.admin?.id ?? null,
    action,
    targetType: target?.type ?? null,
    targetId: target ? String(target.id) : null,
    details,
    ip: clientIp(req),
    createdAt: new Date(),
  });
}

const categoryView = (c: any, games?: number) => ({
  id: c.id,
  name: c.name,
  description: c.description ?? null,
  sort_order: c.sortOrder ?? 0,
  created_at: c.createdAt,
  ...(games !== undefined ? { games } : {}),
});

const gameView = (g: any) => ({
  id: g.id,
  category_id: g.categoryId ?? null,
  name: g.name,
  slug: g.slug,
  description: g.description ?? null,
  rules: g.rules,
  status: g.status,
  config: withDefaults(g.config),
  created_by: g.createdBy ?? null,
  created_at: g.createdAt,
  updated_at: g.updatedAt,
  deleted_at: g.deletedAt ?? null,
});

const Cat = z.object({
  name: plainText(2, 60),
  description: plainText(1, 300).nullable().optional(),
  sortOrder: z.number().int().min(0).max(1000).default(0),
});

r.get('/categories', can('games.read'), async (_req, res) => {
  const categories = await collection('game_categories').find().sort({ sortOrder: 1, name: 1 }).toArray();
  const counts = await collection('games').aggregate([
    { $match: { deletedAt: null } },
    { $group: { _id: '$categoryId', count: { $sum: 1 } } },
  ]).toArray();
  const countById = new Map(counts.map((x: any) => [x._id, x.count]));
  res.json({ items: categories.map((c: any) => categoryView(c, countById.get(c.id) ?? 0)) });
});

r.post('/categories', can('games.write'), async (req, res) => {
  const b = Cat.parse(req.body);
  const c = {
    id: await nextId('game_categories'),
    name: b.name,
    description: b.description ?? null,
    sortOrder: b.sortOrder,
    createdAt: new Date(),
  };
  await collection('game_categories').insertOne(c);
  await auditMongo(req, 'category.create', { type: 'category', id: c.id }, b);
  res.status(201).json(categoryView(c));
});

r.patch('/categories/:id', can('games.write'), async (req, res) => {
  const b = Cat.partial().parse(req.body);
  const id = idParam(req);
  const set: any = {};
  if (b.name !== undefined) set.name = b.name;
  if ('description' in b) set.description = b.description ?? null;
  if (b.sortOrder !== undefined) set.sortOrder = b.sortOrder;

  const result = await collection('game_categories').findOneAndUpdate(
    { id },
    { $set: set },
    { returnDocument: 'after' },
  );
  const c = result;
  if (!c) throw notFound('Category not found');
  await auditMongo(req, 'category.edit', { type: 'category', id }, b);
  res.json(categoryView(c));
});

r.delete('/categories/:id', can('games.write'), async (req, res) => {
  const id = idParam(req);
  if (await collection('games').findOne({ categoryId: id, deletedAt: null })) {
    throw conflict('Move or delete this category’s games first', 'CATEGORY_IN_USE');
  }
  await collection('games').updateMany(
    { categoryId: id, deletedAt: { $ne: null } },
    { $set: { categoryId: null } },
  );
  const result = await collection('game_categories').deleteOne({ id });
  if (!result.deletedCount) throw notFound('Category not found');
  await auditMongo(req, 'category.delete', { type: 'category', id });
  res.json({ ok: true });
});

const GameBody = z.object({
  name: plainText(2, 80),
  description: plainText(1, 500).nullable().optional(),
  categoryId: z.number().int().positive().nullable().optional(),
  rules: z.string().trim().min(20).max(8000).refine((s) => !/[<>]/.test(s), 'Angle brackets are not allowed'),
  config: z.any().optional(),
});

const view = (g: any) => ({ ...gameView(g), config: withDefaults(g.config) });

r.get('/', can('games.read'), async (req, res) => {
  const qp = pageQ.extend({
    status: z.enum(['draft', 'active', 'paused', 'disabled']).optional(),
    categoryId: z.coerce.number().int().positive().optional(),
    search: z.string().trim().max(80).optional(),
  }).parse(req.query);

  const filter: any = { deletedAt: null };
  if (qp.status) filter.status = qp.status;
  if (qp.categoryId) filter.categoryId = qp.categoryId;
  if (qp.search) filter.name = { $regex: qp.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };

  const total = await collection('games').countDocuments(filter);
  const games = await collection('games').find(filter)
    .sort({ createdAt: -1, id: -1 })
    .skip(offsetOf(qp)).limit(qp.pageSize).toArray();

  const ids = games.map((g: any) => g.id);
  const categories = await collection('game_categories').find({
    id: { $in: games.map((g: any) => g.categoryId).filter((x: any) => x != null) },
  }).toArray();
  const categoryById = new Map(categories.map((c: any) => [c.id, c.name]));

  const predictionCounts = ids.length
    ? await collection('predictions').aggregate([
        { $match: { gameId: { $in: ids } } },
        { $group: { _id: '$gameId', count: { $sum: 1 } } },
      ]).toArray()
    : [];
  const predictionByGame = new Map(predictionCounts.map((x: any) => [x._id, x.count]));

  const openRounds = ids.length
    ? await collection('game_rounds').find({ gameId: { $in: ids }, status: 'open' }).toArray()
    : [];
  const roundByGame = new Map(openRounds.map((x: any) => [x.gameId, x]));

  const items = games.map((g: any) => ({
    ...view(g),
    category_name: categoryById.get(g.categoryId) ?? null,
    predictions: predictionByGame.get(g.id) ?? 0,
    open_round: roundByGame.has(g.id)
      ? { id: roundByGame.get(g.id).id, closes_at: roundByGame.get(g.id).closesAt }
      : null,
  }));

  res.json(paged(items, total, qp));
});

r.get('/:id', can('games.read'), async (req, res) => {
  const id = idParam(req);
  const g = await collection('games').findOne({ id, deletedAt: null });
  if (!g) throw notFound('Game not found');
  const category = g.categoryId
    ? await collection('game_categories').findOne({ id: g.categoryId })
    : null;
  res.json({ ...view(g), category_name: category?.name ?? null, fairness: FAIRNESS });
});

r.post('/', can('games.write'), async (req, res) => {
  const b = GameBody.parse(req.body);
  const cfg = withDefaults(b.config ?? {});
  let slug = slugify(b.name);
  if (await collection('games').findOne({ slug, deletedAt: null })) {
    slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
  }

  const now = new Date();
  const g = {
    id: await nextId('games'),
    categoryId: b.categoryId ?? null,
    name: b.name,
    slug,
    description: b.description ?? null,
    rules: b.rules,
    status: 'draft' as const,
    config: cfg,
    createdBy: req.admin?.id ?? null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  await collection('games').insertOne(g);
  await auditMongo(req, 'game.create', { type: 'game', id: g.id }, { name: b.name, config: cfg });
  res.status(201).json(view(g));
});

r.patch('/:id', can('games.write'), async (req, res) => {
  const b = GameBody.partial().parse(req.body);
  const id = idParam(req);
  const cur = await collection('games').findOne({ id, deletedAt: null });
  if (!cur) throw notFound('Game not found');

  const cfg = b.config ? withDefaults({ ...cur.config, ...b.config }) : withDefaults(cur.config);
  const set: any = { config: cfg, updatedAt: new Date() };
  if (b.name !== undefined) set.name = b.name;
  if ('description' in b) set.description = b.description ?? null;
  if ('categoryId' in b) set.categoryId = b.categoryId ?? null;
  if (b.rules !== undefined) set.rules = b.rules;

  const g = await collection('games').findOneAndUpdate(
    { id, deletedAt: null },
    { $set: set },
    { returnDocument: 'after' },
  );
  if (!g) throw notFound('Game not found');

  await auditMongo(req, 'game.edit', { type: 'game', id }, {
    before: { name: cur.name, config: cur.config },
    after: { name: g.name, config: cfg },
  });
  res.json(view(g));
});

r.post('/:id/status', can('games.write'), async (req, res) => {
  const b = z.object({ action: z.enum(['activate', 'pause', 'disable']) }).parse(req.body);
  const id = idParam(req);
  const status = { activate: 'active', pause: 'paused', disable: 'disabled' }[b.action];
  const g = await collection('games').findOneAndUpdate(
    { id, deletedAt: null },
    { $set: { status, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!g) throw notFound('Game not found');
  if (b.action === 'activate') await openRoundIfNeeded(id);
  await auditMongo(req, `game.${b.action}`, { type: 'game', id });
  res.json(view(g));
});

r.delete('/:id', can('games.write'), async (req, res) => {
  const id = idParam(req);
  const g = await collection('games').findOne({ id, deletedAt: null });
  if (!g) throw notFound('Game not found');

  const openRound = await collection('game_rounds').findOne({ gameId: id, status: 'open' });
  if (openRound && await collection('predictions').findOne({ roundId: openRound.id, status: 'pending' })) {
    throw conflict('Cannot delete a game with pending predictions', 'PENDING_PREDICTIONS');
  }

  const now = new Date();
  await collection('games').updateOne(
    { id, deletedAt: null },
    { $set: { deletedAt: now, status: 'disabled', updatedAt: now } },
  );
  await collection('game_rounds').updateMany(
    { gameId: id, status: 'open' },
    { $set: { status: 'cancelled', cancelReason: 'Game deleted' } },
  );
  await auditMongo(req, 'game.delete', { type: 'game', id });
  res.json({ ok: true });
});

r.get('/:id/rounds', can('games.read'), async (req, res) => {
  const id = idParam(req);
  const qp = pageQ.parse(req.query);
  const filter = { gameId: id };
  const total = await collection('game_rounds').countDocuments(filter);
  const rounds = await collection('game_rounds').find(filter)
    .sort({ id: -1 }).skip(offsetOf(qp)).limit(qp.pageSize).toArray();

  const roundIds = rounds.map((x: any) => x.id);
  const stats = roundIds.length
    ? await collection('predictions').aggregate([
        { $match: { roundId: { $in: roundIds } } },
        { $group: { _id: '$roundId', predictions: { $sum: 1 }, points_staked: { $sum: '$pointsStaked' } } },
      ]).toArray()
    : [];
  const statsByRound = new Map(stats.map((x: any) => [x._id, x]));

  const items = rounds.map((x: any) => {
    const s: any = statsByRound.get(x.id) ?? { predictions: 0, points_staked: 0 };
    return {
      id: x.id,
      status: x.status,
      opens_at: x.opensAt,
      closes_at: x.closesAt,
      commitment: x.commitment,
      seed: x.status === 'settled' ? x.seed : null,
      result_number: x.resultNumber,
      settled_at: x.settledAt,
      cancel_reason: x.cancelReason,
      predictions: s.predictions,
      points_staked: s.points_staked,
    };
  });
  res.json(paged(items, total, qp));
});

r.post('/:id/settle', can('games.write'), async (req, res) => {
  const id = idParam(req);
  const out = await settleRound(id);
  await auditMongo(req, 'round.settle_early', { type: 'round', id }, out);
  res.json(out);
});

r.post('/:id/cancel', can('games.write'), async (req, res) => {
  const b = z.object({ reason: z.string().trim().min(3).max(300) }).parse(req.body);
  const id = idParam(req);
  const out = await cancelRound(id, b.reason);
  await auditMongo(req, 'round.cancel', { type: 'round', id }, { reason: b.reason, ...out });
  res.json(out);
});

export default r;

export const roundsRouter = Router();
export const predictionsRouter = Router();

predictionsRouter.get('/', can('predictions.read'), async (req, res) => {
  const qp = pageQ.extend({
    status: z.enum(['pending', 'completed', 'cancelled']).optional(),
    gameId: z.coerce.number().int().positive().optional(),
    userId: z.coerce.number().int().positive().optional(),
    from: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(),
    to: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(),
  }).parse(req.query);

  const filter: any = {};
  if (qp.status) filter.status = qp.status;
  if (qp.gameId) filter.gameId = qp.gameId;
  if (qp.userId) filter.userId = qp.userId;
  if (qp.from || qp.to) {
    filter.createdAt = {};
    if (qp.from) filter.createdAt.$gte = new Date(`${qp.from}T00:00:00.000Z`);
    if (qp.to) filter.createdAt.$lte = new Date(`${qp.to}T23:59:59.999Z`);
  }

  const total = await collection('predictions').countDocuments(filter);
  const preds = await collection('predictions').find(filter)
    .sort({ createdAt: -1, id: -1 }).skip(offsetOf(qp)).limit(qp.pageSize).toArray();

  const userIds = [...new Set(preds.map((p: any) => p.userId))];
  const gameIds = [...new Set(preds.map((p: any) => p.gameId))];
  const predictionIds = preds.map((p: any) => p.id);
  const [users, games, results] = await Promise.all([
    collection('users').find({ id: { $in: userIds } }, { projection: { id: 1, username: 1 } }).toArray(),
    collection('games').find({ id: { $in: gameIds } }, { projection: { id: 1, name: 1 } }).toArray(),
    collection('prediction_results').find({ predictionId: { $in: predictionIds } }).toArray(),
  ]);
  const userById = new Map(users.map((u: any) => [u.id, u.username]));
  const gameById = new Map(games.map((g: any) => [g.id, g.name]));
  const resultById = new Map(results.map((x: any) => [x.predictionId, x]));

  const items = preds.map((p: any) => {
    const result: any = resultById.get(p.id);
    return {
      id: p.id,
      prediction_code: `PRD-${String(p.id).padStart(8, '0')}`,
      user_id: p.userId,
      username: userById.get(p.userId) ?? null,
      game_id: p.gameId,
      game_name: gameById.get(p.gameId) ?? null,
      round_id: p.roundId,
      type: p.type,
      choice: p.choice,
      points_staked: p.pointsStaked,
      status: p.status,
      outcome: result?.outcome ?? null,
      result_number: result?.resultNumber ?? null,
      points_awarded: result?.pointsAwarded ?? null,
      created_at: p.createdAt,
    };
  });
  res.json(paged(items, total, qp));
});

predictionsRouter.get('/:id', can('predictions.read'), async (req, res) => {
  const id = idParam(req);
  const p = await collection('predictions').findOne({ id });
  if (!p) throw notFound('Prediction not found');

  const [user, game, round, result] = await Promise.all([
    collection('users').findOne({ id: p.userId }, { projection: { username: 1 } }),
    collection('games').findOne({ id: p.gameId }, { projection: { name: 1 } }),
    collection('game_rounds').findOne({ id: p.roundId }),
    collection('prediction_results').findOne({ predictionId: id }),
  ]);

  res.json({
    id: p.id,
    prediction_code: `PRD-${String(p.id).padStart(8, '0')}`,
    user_id: p.userId,
    username: user?.username ?? null,
    game_id: p.gameId,
    game_name: game?.name ?? null,
    round_id: p.roundId,
    type: p.type,
    choice: p.choice,
    points_staked: p.pointsStaked,
    status: p.status,
    created_at: p.createdAt,
    outcome: result?.outcome ?? null,
    result_number: result?.resultNumber ?? null,
    points_awarded: result?.pointsAwarded ?? null,
    resulted_at: result?.createdAt ?? null,
    commitment: round?.commitment ?? null,
    seed: round?.status === 'settled' ? round.seed : null,
  });
});
