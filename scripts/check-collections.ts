import { connectMongo, getMongo, closeMongo } from '../src/db/mongo.js';

try {
  await connectMongo();

  const db = getMongo();
  const names = await db.listCollections().toArray();

  console.log('\n===== COLLECTION COUNTS =====');
  for (const item of names) {
    const count = await db.collection(item.name).countDocuments({});
    console.log(item.name, '=>', count);
  }

  console.log('\n===== GAME CATEGORIES =====');
  console.table(await db.collection('game_categories').find({}).toArray());

  console.log('\n===== MIGRATION CHECK COMPLETE =====');
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await closeMongo();
}
