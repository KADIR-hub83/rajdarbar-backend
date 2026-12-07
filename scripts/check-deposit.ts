import '../src/config/env.js';
import { connectMongo, closeMongo, collection } from '../src/db/mongo.js';
import { verifyPayUTransaction } from '../src/services/payu.js';

const arg = process.argv[2]; // txnid; na do to last 5 deposits
await connectMongo();

const rows: any[] = arg
  ? await collection('deposits').find({ txnid: arg }).toArray()
  : await collection('deposits').find({}).sort({ id: -1 }).limit(5).toArray();

for (const d of rows) {
  const led: any = await collection('virtual_points_ledger').findOne({ ref: `deposit:${d.id}` });
  const acc: any = await collection('virtual_points_accounts').findOne({ userId: d.userId });
  let payu: any = null;
  try { payu = await verifyPayUTransaction(d.txnid); } catch (e: any) { payu = { error: e.message }; }

  console.log('────────────────────────────');
  console.log('txnid        :', d.txnid);
  console.log('user         :', d.userId);
  console.log('deposit      :', d.status, d.needsReview ? '(NEEDS REVIEW)' : '');
  console.log('PayU says    :', payu?.status, '| verified:', payu?.verified, '| amount:', payu?.amount);
  console.log('wallet credit:', led ? `YES +${led.amount}` : 'NO');
  console.log('balance now  :', acc?.balance);
  const ok = d.status === 'success' && !!led;
  const stuck = payu?.verified && !ok;
  console.log('RESULT       :', ok ? 'OK, credited' : stuck ? 'PAID BUT NOT CREDITED (reconciler will fix in <20s)' : d.status);
}
await closeMongo();