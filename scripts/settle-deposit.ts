import '../src/config/env.js';
import { connectMongo, closeMongo, collection } from '../src/db/mongo.js';
import { settleDeposit } from '../src/routes/deposits.js';

const txnid = process.argv[2];
if (!txnid || txnid.startsWith('#')) {
  console.error('Usage: npx tsx scripts/settle-deposit.ts <txnid>');
  process.exit(1);
}

await connectMongo();
const d: any = await collection('deposits').findOne({ txnid });
if (!d) {
  console.error('Deposit not found:', txnid);
} else {
  const status = await settleDeposit(d);
  const acc: any = await collection('virtual_points_accounts').findOne({ userId: d.userId });
  console.log('settled status:', status, '| balance now:', acc?.balance);
}
await closeMongo();