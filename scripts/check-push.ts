/**
 * Push notification self-check.
 *
 *   npx tsx scripts/check-push.ts                      -> checks setup only (sends nothing)
 *   npx tsx scripts/check-push.ts --send               -> also sends a REAL test notification to the newest phone
 *   npx tsx scripts/check-push.ts --send --user 12     -> ... to phones of user #12
 *   npx tsx scripts/check-push.ts --send --image https://example.com/banner.jpg   -> test with a picture
 *   npx tsx scripts/check-push.ts --clean              -> removes duplicate records of the same phone
 */
import 'dotenv/config';
import { closeMongo, collection, connectMongo } from '../src/db/mongo.js';
import { deliver, fcmPing, fcmStatus, type PushDevice } from '../src/services/push.js';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const val = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

const ok = (m: string) => console.log(`  ✅ ${m}`);
const bad = (m: string) => console.log(`  ❌ ${m}`);
const info = (m: string) => console.log(`  ℹ️  ${m}`);

async function main() {
  let failed = false;
  console.log('\n1) Firebase key (Android sending)');
  const st = fcmStatus();
  if (!st.configured) { bad('Service account key not found in .env  (set FCM_SERVICE_ACCOUNT_B64)'); failed = true; }
  else {
    const ping = await fcmPing();
    if (ping.ok) ok(ping.message); else { bad(ping.message); failed = true; }
  }

  console.log('\n2) Phones registered in the database');
  await connectMongo();
  const devices = collection('push_devices');
  if (flag('--clean')) {
    const dups = await devices.aggregate([{ $group: { _id: '$token', ids: { $push: '$id' }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }]).toArray();
    let removed = 0;
    for (const d of dups as any[]) { const keep = Math.min(...d.ids); removed += (await devices.deleteMany({ token: d._id, id: { $ne: keep } })).deletedCount; }
    ok(`Cleanup: removed ${removed} duplicate phone record(s)`);
  }
  const [total, android, ios, linked] = await Promise.all([
    devices.countDocuments({ invalidAt: null }),
    devices.countDocuments({ invalidAt: null, platform: 'android' }),
    devices.countDocuments({ invalidAt: null, platform: 'ios' }),
    devices.distinct('userId', { invalidAt: null, userId: { $ne: null } }),
  ]);
  if (!total) { bad('0 phones registered. Open the app on a real device (development build, not Expo Go) and allow notifications.'); failed = true; }
  else ok(`${total} phone(s): ${android} Android, ${ios} iPhone, ${linked.length} linked to a signed-in user`);

  const recent = await devices.find({ invalidAt: null }).sort({ updatedAt: -1 }).limit(5).toArray();
  recent.forEach((d: any) => info(`device #${d.id}  ${d.platform}/${d.provider}  user=${d.userId ?? 'not signed in'}  last seen ${new Date(d.lastSeenAt ?? d.updatedAt).toLocaleString()}`));

  console.log('\n3) Automatic notification templates');
  const tpls = await collection('push_templates').find({}).toArray();
  if (!tpls.length) info('Templates are created on first use – open Admin → Push Notifications → Automatic notifications once.');
  tpls.forEach((t: any) => info(`${t.key}: ${t.enabled ? 'ON' : 'OFF'}  "${t.title}"`));

  if (flag('--send')) {
    console.log('\n4) Sending a REAL test notification');
    const userId = val('--user') ? Number(val('--user')) : null;
    const docs = await devices.find({ invalidAt: null, ...(userId ? { userId } : {}) }).sort({ updatedAt: -1 }).limit(userId ? 20 : 1).toArray();
    if (!docs.length) { bad(userId ? `No registered phone for user #${userId}` : 'No phone to send to'); failed = true; }
    else {
      const targets: PushDevice[] = docs.map((d: any) => ({ id: d.id, deviceId: d.deviceId, token: d.token, provider: d.provider, platform: d.platform, userId: d.userId ?? null }));
      const r = await deliver(targets, () => ({
        title: '✅ RajDarbar test notification', body: 'If you can see this, push notifications from the admin panel will work.',
        imageUrl: val('--image') ?? null, route: 'history',
      }));
      if (r.sent) ok(`Sent to ${r.sent} phone(s). Look at the phone's notification tray – tapping it should open Bid History.`);
      if (r.invalid) bad(`${r.invalid} token(s) are no longer valid and were switched off (open the app again to re-register)`);
      if (r.failed) { bad(`${r.failed} failed: ${r.firstError}`); }
      if (!r.sent) failed = true;
    }
  } else {
    console.log('\n   (add --send to send a real test to your phone)');
  }

  console.log(failed ? '\nRESULT: ❌ not ready – fix the red items above\n' : '\nRESULT: ✅ everything needed for admin-panel notifications is in place\n');
  await closeMongo();
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => { console.error('Check crashed:', e); await closeMongo().catch(() => {}); process.exit(1); });