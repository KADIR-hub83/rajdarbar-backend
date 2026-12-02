import { connectMongo, collection, closeMongo } from '../src/db/mongo.js';

try {
  await connectMongo();

  const games = collection('games');

  const total = await games.countDocuments({});
  const visible = await games.countDocuments({ deletedAt: null });
  const deleted = await games.countDocuments({ deletedAt: { $ne: null } });
  const missingField = await games.countDocuments({ deletedAt: { $exists: false } });

  const statuses = await games.aggregate([
    { $group: { _id: '$status', count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]).toArray();

  const list = await games.find(
    {},
    { projection: { id: 1, name: 1, status: 1, deletedAt: 1, categoryId: 1 } }
  ).sort({ id: 1 }).toArray();

  console.log('\n===== ACTUAL GAMES COUNT =====');
  console.log({ total, visibleDeletedAtNull: visible, deleted, missingField });

  console.log('\n===== STATUS-WISE COUNT =====');
  console.table(statuses);

  console.log('\n===== ALL GAMES IN DATABASE =====');
  console.table(list.map(g => ({
    id: g.id,
    name: g.name,
    status: g.status,
    deletedAt: g.deletedAt ?? 'NULL/MISSING',
    categoryId: g.categoryId,
  })));
} catch (err) {
  console.error('Diagnostic failed:', err);
  process.exitCode = 1;
} finally {
  await closeMongo();
}
