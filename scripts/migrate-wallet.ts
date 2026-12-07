import '../src/config/env.js';
import { connectMongo, closeMongo, collection } from '../src/db/mongo.js';
import { creditWallet } from '../src/services/wallet.js';

await connectMongo();
const rows = await collection('users').find({ walletBalancePaise: { $gt: 0 } } as any).toArray();
for (const u of rows as any[]) {
  const paise = Math.round(u.walletBalancePaise);
  await creditWallet(u.id, paise, { refType: 'wallet_migration', refId: u.id, note: 'Moved old wallet balance' });
  await collection('users').updateOne({ id: u.id } as any, { $set: { walletBalancePaise: 0 } });
  console.log('migrated', u.id, paise / 100);
}
await closeMongo();