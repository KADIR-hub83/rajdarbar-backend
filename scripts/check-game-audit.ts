import { connectMongo, collection, closeMongo } from '../src/db/mongo.js';

try {
  await connectMongo();

  const logs = collection('admin_activity_logs');

  const totalGameLogs = await logs.countDocuments({
    action: { $regex: '^game\\.' },
  });

  console.log('\n===== GAME AUDIT COUNT =====');
  console.log('Total game-related audit entries:', totalGameLogs);

  const records = await logs.find({
    action: { $regex: '^game\\.' },
  }).sort({ createdAt: -1 }).limit(100).toArray();

  console.log('\n===== RECENT GAME AUDIT LOGS =====');
  console.table(records.map((x: any) => ({
    action: x.action,
    adminId: x.adminId,
    targetType: x.target?.type,
    targetId: x.target?.id,
    details: JSON.stringify(x.details),
    createdAt: x.createdAt,
  })));

  console.log('\n===== ALL GAME DELETE EVENTS =====');
  const deleted = await logs.find({
    action: 'game.delete',
  }).sort({ createdAt: -1 }).toArray();

  console.table(deleted.map((x: any) => ({
    adminId: x.adminId,
    target: JSON.stringify(x.target),
    createdAt: x.createdAt,
  })));
} catch (err) {
  console.error('Audit diagnostic failed:', err);
  process.exitCode = 1;
} finally {
  await closeMongo();
}
