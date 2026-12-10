// import { collection, isMongoDuplicateKey, nextId, withMongoTransaction } from '../db/mongo.js';
// import { decrypt, encrypt, hashValue, last4 } from '../lib/payoutSecure.js';
// import { getBalance, hold, InsufficientBalance, release } from './payoutWallet.js';
// import { adminApprove, adminMarkPaid, adminMarkFailed, getAmounts } from './payoutGateway.js';

// /* ───────────── common ───────────── */

// export class PayoutError extends Error {
//   constructor(public status: number, message: string) { super(message); }
// }

// export const CFG = {
//   min: Number(process.env.WITHDRAW_MIN ?? 100),
//   max: Number(process.env.WITHDRAW_MAX ?? 50000),
//   maxPending: Number(process.env.WITHDRAW_MAX_PENDING ?? 3),
//   requireVerified: process.env.WITHDRAW_REQUIRE_VERIFIED === 'true',
//   maxPerType: 5,
// };

// type MethodDoc = {
//   id: number; userId: number | string; type: 'bank' | 'upi'; holderName: string;
//   bankName?: string; accountEnc?: string; accountHash?: string; accountLast4?: string;
//   ifsc?: string; upiId?: string; isDefault: boolean;
//   status: 'pending' | 'verified' | 'rejected'; rejectReason?: string | null;
//   deletedAt: Date | null; createdAt: Date; updatedAt: Date;
// };

// type WithdrawalDoc = {
//   id: number; userId: number | string; methodId: number; amount: number;
//   status: 'pending' | 'approved' | 'paid' | 'rejected';
//   methodType: 'bank' | 'upi'; methodLabel: string;
//   utr?: string | null; rejectReason?: string | null;
//   processedBy?: number | string | null; processedAt?: Date | null; paidAt?: Date | null;
//   createdAt: Date; updatedAt: Date;
// };

// const methods = () => collection<any>('payment_methods');
// const withdrawals = () => collection<any>('withdrawals');

// const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// const toId = (v: unknown): number => {
//   const n = Number(v);
//   if (!Number.isInteger(n) || n <= 0) throw new PayoutError(400, 'Invalid id');
//   return n;
// };

// const mapMethod = (m: MethodDoc) => ({
//   id: String(m.id),
//   type: m.type,
//   holder_name: m.holderName,
//   bank_name: m.bankName ?? null,
//   account_number_masked: m.accountLast4 ? `••••${m.accountLast4}` : null,
//   ifsc: m.ifsc ?? null,
//   upi_id: m.upiId ?? null,
//   is_default: m.isDefault,
//   status: m.status,
//   created_at: m.createdAt,
// });

// const mapWithdrawal = (w: WithdrawalDoc) => ({
//   id: String(w.id),
//   amount: w.amount,
//   status: w.status,
//   method_type: w.methodType,
//   method_label: w.methodLabel,
//   utr: w.utr ?? null,
//   reject_reason: w.rejectReason ?? null,
//   created_at: w.createdAt,
// });

// const labelOf = (m: MethodDoc) =>
//   m.type === 'bank' ? `${m.bankName} •••• ${m.accountLast4}` : (m.upiId as string);

// /* ───────────── validation ───────────── */

// const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
// const UPI_RE = /^[a-z0-9.\-_]{2,256}@[a-z]{2,64}$/;

// function parseNewMethod(b: any) {
//   if (b?.type === 'bank') {
//     const holder = String(b.holder_name ?? '').trim();
//     const bank = String(b.bank_name ?? '').trim();
//     const acc = String(b.account_number ?? '').trim();
//     const ifsc = String(b.ifsc ?? '').trim().toUpperCase();
//     if (holder.length < 3 || holder.length > 80) throw new PayoutError(400, 'Account holder ka naam sahi daalein');
//     if (bank.length < 2 || bank.length > 60) throw new PayoutError(400, 'Bank ka naam sahi daalein');
//     if (!/^\d{9,18}$/.test(acc)) throw new PayoutError(400, 'Account number 9–18 digit ka hona chahiye');
//     if (!IFSC_RE.test(ifsc)) throw new PayoutError(400, 'Invalid IFSC code');
//     return { type: 'bank' as const, holder, bank, acc, ifsc };
//   }
//   if (b?.type === 'upi') {
//     const upi = String(b.upi_id ?? '').trim().toLowerCase();
//     const holder = String(b.holder_name ?? '').trim().slice(0, 80);
//     if (!UPI_RE.test(upi)) throw new PayoutError(400, 'Invalid UPI ID');
//     return { type: 'upi' as const, holder, upi };
//   }
//   throw new PayoutError(400, 'type must be "bank" or "upi"');
// }

// /* ───────────── USER: payment methods ───────────── */

// export async function listMethods(userId: number | string) {
//   const rows = await methods()
//     .find({ userId, deletedAt: null })
//     .sort({ isDefault: -1, createdAt: -1 })
//     .toArray();
//   return { items: rows.map(mapMethod) };
// }

// export async function addMethod(userId: number | string, body: any) {
//   const p = parseNewMethod(body);
//   const existing = await methods().find({ userId, deletedAt: null }).toArray();

//   if (existing.filter((m) => m.type === p.type).length >= CFG.maxPerType) {
//     throw new PayoutError(400, `Maximum ${CFG.maxPerType} ${p.type === 'bank' ? 'bank accounts' : 'UPI IDs'} allowed`);
//   }

//   const now = new Date();
//   const base = {
//     id: await nextId('payment_methods'),
//     userId,
//     isDefault: existing.length === 0,
//     status: 'pending',
//     rejectReason: null,
//     deletedAt: null,
//     createdAt: now,
//     updatedAt: now,
//   };

//   let doc: any;
//   if (p.type === 'bank') {
//     const hash = hashValue(`${p.acc}:${p.ifsc}`);
//     if (existing.some((m) => m.accountHash === hash)) throw new PayoutError(409, 'Ye bank account pehle se added hai');
//     doc = {
//       ...base, type: 'bank', holderName: p.holder, bankName: p.bank,
//       accountEnc: encrypt(p.acc), accountHash: hash, accountLast4: last4(p.acc), ifsc: p.ifsc,
//     };
//   } else {
//     if (existing.some((m) => m.upiId === p.upi)) throw new PayoutError(409, 'Ye UPI ID pehle se added hai');
//     doc = { ...base, type: 'upi', holderName: p.holder, upiId: p.upi };
//   }

//   try {
//     await methods().insertOne(doc);
//   } catch (e) {
//     if (isMongoDuplicateKey(e)) throw new PayoutError(409, 'Already exists');
//     throw e;
//   }
//   return mapMethod(doc);
// }

// export async function setDefault(userId: number | string, rawId: unknown) {
//   const id = toId(rawId);
//   await withMongoTransaction(async (session) => {
//     const m = await methods().findOne({ id, userId, deletedAt: null }, { session });
//     if (!m) throw new PayoutError(404, 'Method not found');
//     await methods().updateMany({ userId }, { $set: { isDefault: false } }, { session });
//     await methods().updateOne({ id }, { $set: { isDefault: true, updatedAt: new Date() } }, { session });
//   });
//   return { ok: true };
// }

// export async function removeMethod(userId: number | string, rawId: unknown) {
//   const id = toId(rawId);
//   await withMongoTransaction(async (session) => {
//     const m = await methods().findOne({ id, userId, deletedAt: null }, { session });
//     if (!m) throw new PayoutError(404, 'Method not found');

//     // soft delete: withdrawal history safe rahe
//     await methods().updateOne(
//       { id }, { $set: { deletedAt: new Date(), isDefault: false, updatedAt: new Date() } }, { session },
//     );

//     if (m.isDefault) {
//       const next = await methods().findOne({ userId, deletedAt: null }, { sort: { createdAt: 1 }, session });
//       if (next) await methods().updateOne({ id: next.id }, { $set: { isDefault: true } }, { session });
//     }
//   });
//   return { ok: true };
// }

// /* ───────────── USER: withdrawals ───────────── */

// export async function listWithdrawals(userId: number | string) {
//   const [balance, rows] = await Promise.all([
//     getBalance(userId),
//     withdrawals().find({ userId }).sort({ id: -1 }).limit(100).toArray(),
//   ]);
//  return { balance, ...(await getAmounts()), min_amount: CFG.min, max_amount: CFG.max, items: rows.map(mapWithdrawal) };
// }

// export async function requestWithdrawal(userId: number | string, body: any) {
//   const amount = Number(body?.amount);
//   const methodId = toId(body?.method_id);

//   if (!Number.isInteger(amount)) throw new PayoutError(400, 'Amount sahi daalein');
//   if (amount < CFG.min) throw new PayoutError(400, `Minimum withdrawal ₹${CFG.min} hai`);
//   if (amount > CFG.max) throw new PayoutError(400, `Maximum withdrawal ₹${CFG.max} hai`);

//   try {
//     const doc = await withMongoTransaction(async (session) => {
//       const m = await methods().findOne({ id: methodId, userId, deletedAt: null }, { session });
//       if (!m) throw new PayoutError(404, 'Payment method not found');
//       if (m.status === 'rejected') throw new PayoutError(400, 'Ye payment method reject ho chuka hai');
//       if (CFG.requireVerified && m.status !== 'verified') {
//         throw new PayoutError(400, 'Payment method abhi verify nahi hua hai');
//       }

//       const pending = await withdrawals().countDocuments({ userId, status: 'pending' }, { session });
//       if (pending >= CFG.maxPending) {
//         throw new PayoutError(400, `Ek time par maximum ${CFG.maxPending} pending requests allowed hain`);
//       }

//       const now = new Date();
//       const row: WithdrawalDoc = {
//         id: await nextId('withdrawals'),
//         userId, methodId, amount, status: 'pending',
//         methodType: m.type, methodLabel: labelOf(m),
//         utr: null, rejectReason: null, processedBy: null, processedAt: null, paidAt: null,
//         createdAt: now, updatedAt: now,
//       };
//       await withdrawals().insertOne(row, { session });
//       await hold(session, userId, amount, `withdrawal:${row.id}`); // balance cut
//       return row;
//     });
//     return mapWithdrawal(doc);
//   } catch (e) {
//     if (e instanceof InsufficientBalance) throw new PayoutError(400, 'Balance kam hai');
//     throw e;
//   }
// }

// /* ───────────── ADMIN helpers ───────────── */

// function pageOf(q: any) {
//   const page = Math.max(1, Number(q.page) || 1);
//   const pageSize = Math.min(100, Math.max(1, Number(q.pageSize) || 20));
//   return { page, pageSize, skip: (page - 1) * pageSize };
// }

// async function usersMap(ids: Array<number | string>) {
//   const uniq = [...new Set(ids)];
//   if (!uniq.length) return new Map<string, any>();
//   const rows = await collection<any>('users')
//     .find({ $or: [{ id: { $in: uniq } }, { _id: { $in: uniq as any } }] })
//     .project({ id: 1, username: 1, fullName: 1, full_name: 1, mobile: 1 })
//     .toArray();
//   const map = new Map<string, any>();
//   rows.forEach((u: any) =>
//     map.set(String(u.id ?? u._id), {
//       id: u.id ?? u._id,
//       username: u.username ?? null,
//       full_name: u.fullName ?? u.full_name ?? null,
//       mobile: u.mobile ?? null,
//     }),
//   );
//   return map;
// }

// async function userIdsMatching(q: string): Promise<Array<number | string>> {
//   const rx = new RegExp(esc(q), 'i');
//   const rows = await collection<any>('users')
//     .find({ $or: [{ username: rx }, { mobile: rx }, { fullName: rx }] })
//     .project({ id: 1 }).limit(200).toArray();
//   return rows.map((u: any) => u.id ?? u._id);
// }

// /* ───────────── ADMIN: withdrawals ───────────── */

// function dayRange(q: any) {
//   const r: any = {};
//   if (/^\d{4}-\d{2}-\d{2}$/.test(String(q.from ?? ''))) r.$gte = new Date(`${q.from}T00:00:00+05:30`);
//   if (/^\d{4}-\d{2}-\d{2}$/.test(String(q.to ?? ''))) r.$lte = new Date(`${q.to}T23:59:59.999+05:30`);
//   return Object.keys(r).length ? r : undefined;
// }

// export async function adminListWithdrawals(q: any) {
//   const { page, pageSize, skip } = pageOf(q);
//   const filter: any = {};
//   const status = String(q.status ?? '');
//   if (['pending', 'approved', 'paid', 'rejected'].includes(status)) filter.status = status;

//   const rg = dayRange(q);
//   if (rg) filter.createdAt = rg;

//   const text = String(q.q ?? '').trim();
//   if (text) {
//     const rx = new RegExp(esc(text), 'i');
//     filter.$or = [{ utr: rx }, { methodLabel: rx }, { userId: { $in: await userIdsMatching(text) } }];
//   }

//   const [total, rows] = await Promise.all([
//     withdrawals().countDocuments(filter),
//     withdrawals().find(filter).sort({ id: -1 }).skip(skip).limit(pageSize).toArray(),
//   ]);
//   const um = await usersMap(rows.map((r) => r.userId));

//   return {
//     page, pageSize, total,
//     items: rows.map((w) => {
//       const u = um.get(String(w.userId));
//       return {
//         ...mapWithdrawal(w),
//         user_id: w.userId,
//         username: u?.username ?? null,
//         method: w.methodLabel,
//         reference: w.utr ?? null,
//         processed_at: w.processedAt ?? null,
//       };
//     }),
//   };
// }

// export async function adminSummary(q: any) {
//   const match: any = {};
//   const rg = dayRange(q);
//   if (rg) match.createdAt = rg;
//   const g = await withdrawals().aggregate([
//     { $match: match },
//     { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
//   ]).toArray();
//   const by = (s: string) => (g.find((x: any) => x._id === s) as any) ?? { count: 0, amount: 0 };
//   const live = ['pending', 'approved', 'paid'].map(by);
//   return {
//     count: g.reduce((a: number, x: any) => a + x.count, 0),
//     total_amount: live.reduce((a, x) => a + x.amount, 0), // rejected ko chhod kar
//     pending_count: by('pending').count, pending_amount: by('pending').amount,
//     approved_count: by('approved').count, approved_amount: by('approved').amount,
//     paid_count: by('paid').count, paid_amount: by('paid').amount,
//     rejected_count: by('rejected').count, rejected_amount: by('rejected').amount,
//   };
// }

// /** Panel ka single endpoint: { action: 'approve' | 'reject' | 'pay', reason?, utr? } */
// export async function adminStatus(adminId: number | string, rawId: unknown, body: any) {
//   const a = String(body?.action ?? '');
//   if (a === 'approve') return adminApprove(adminId, rawId);
//   if (a === 'reject') return adminReject(adminId, rawId, body);
//   if (a === 'pay') return adminMarkPaid(adminId, rawId, { utr: body?.utr ?? body?.reason });
//   throw new PayoutError(400, 'Invalid action');
// }

// export async function adminExportCsv(q: any) {
//   const { items } = await adminListWithdrawals({ ...q, page: 1, pageSize: 100 });
//   // 100+ rows ke liye seedha query chalayein
//   const filter: any = {};
//   if (['pending', 'approved', 'paid', 'rejected'].includes(String(q.status))) filter.status = q.status;
//   const rg = dayRange(q);
//   if (rg) filter.createdAt = rg;
//   const rows = await withdrawals().find(filter).sort({ id: -1 }).limit(5000).toArray();
//   void items;
//   const cell = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
//   const head = ['id', 'user_id', 'amount', 'status', 'method', 'utr', 'reject_reason', 'created_at'];
//   const lines = rows.map((w: any) =>
//     [w.id, w.userId, w.amount, w.status, w.methodLabel, w.utr, w.rejectReason, new Date(w.createdAt).toISOString()].map(cell).join(','));
//   return [head.join(','), ...lines].join('\n');
// }

// export async function adminWithdrawalStats() {
//   const g = await withdrawals().aggregate([
//     { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
//   ]).toArray();
//   const out: Record<string, { count: number; amount: number }> = {
//     pending: { count: 0, amount: 0 }, approved: { count: 0, amount: 0 },
//     paid: { count: 0, amount: 0 }, rejected: { count: 0, amount: 0 },
//   };
//   g.forEach((r: any) => { out[r._id] = { count: r.count, amount: r.amount }; });
//   return out;
// }

// /** Detail: yahan full (decrypted) account number milta hai, sirf payout ke liye. */
// export async function adminWithdrawalDetail(adminId: number | string, rawId: unknown) {
//   const id = toId(rawId);
//   const w = await withdrawals().findOne({ id });
//   if (!w) throw new PayoutError(404, 'Withdrawal not found');
//   const m = await methods().findOne({ id: w.methodId });
//   const um = await usersMap([w.userId]);

//   console.info(`[AUDIT] admin=${adminId} viewed payout details withdrawal=${id}`);

//   return {
//     ...mapWithdrawal(w),
//     user: um.get(String(w.userId)) ?? null,
//     processed_by: w.processedBy ?? null,
//     processed_at: w.processedAt ?? null,
//     paid_at: w.paidAt ?? null,
//     payout: m && {
//       type: m.type,
//       holder_name: m.holderName,
//       bank_name: m.bankName ?? null,
//       account_number: m.accountEnc ? decrypt(m.accountEnc) : null,
//       ifsc: m.ifsc ?? null,
//       upi_id: m.upiId ?? null,
//       method_status: m.status,
//     },
//   };
// }

// export async function adminApprove(adminId: number | string, rawId: unknown) {
//   const id = toId(rawId);
//   const now = new Date();
//   const r = await withdrawals().findOneAndUpdate(
//     { id, status: 'pending' },
//     { $set: { status: 'approved', processedBy: adminId, processedAt: now, updatedAt: now } },
//     { returnDocument: 'after' },
//   );
//   if (!r) await explainConflict(id);
//   return mapWithdrawal(r as any);
// }

// export async function adminMarkPaid(adminId: number | string, rawId: unknown, body: any) {
//   const id = toId(rawId);
//   const utr = String(body?.utr ?? '').trim();
//   if (utr.length < 6 || utr.length > 40) throw new PayoutError(400, 'UTR / reference number daalein (6–40 chars)');

//   const now = new Date();
//   try {
//     const r = await withdrawals().findOneAndUpdate(
//       { id, status: { $in: ['pending', 'approved'] } },
//       { $set: { status: 'paid', utr, paidAt: now, processedBy: adminId, processedAt: now, updatedAt: now } },
//       { returnDocument: 'after' },
//     );
//     if (!r) await explainConflict(id);
//     return mapWithdrawal(r as any);
//   } catch (e) {
//     if (isMongoDuplicateKey(e)) throw new PayoutError(409, 'Ye UTR pehle se use ho chuka hai');
//     throw e;
//   }
// }

// export async function adminReject(adminId: number | string, rawId: unknown, body: any) {
//   const id = toId(rawId);
//   const reason = String(body?.reason ?? '').trim();
//   if (reason.length < 3 || reason.length > 200) throw new PayoutError(400, 'Reject reason daalein (3–200 chars)');

//   const row = await withMongoTransaction(async (session) => {
//     const now = new Date();
//     const r = await withdrawals().findOneAndUpdate(
//       { id, status: { $in: ['pending', 'approved'] } },
//       { $set: { status: 'rejected', rejectReason: reason, processedBy: adminId, processedAt: now, updatedAt: now } },
//       { returnDocument: 'after', session },
//     );
//     if (!r) return null;
//     await release(session, r.userId, r.amount, `withdrawal-refund:${id}`); // refund
//     return r;
//   });

//   if (!row) await explainConflict(id);
//   return mapWithdrawal(row as any);
// }

// async function explainConflict(id: number): Promise<never> {
//   const w = await withdrawals().findOne({ id }, { projection: { status: 1 } });
//   if (!w) throw new PayoutError(404, 'Withdrawal not found');
//   throw new PayoutError(409, `Request already ${w.status}`);
// }

// /* ───────────── ADMIN: payment method verification ───────────── */

// export async function adminListMethods(q: any) {
//   const { page, pageSize, skip } = pageOf(q);
//   const filter: any = { deletedAt: null };
//   const status = String(q.status ?? '');
//   const type = String(q.type ?? '');
//   if (['pending', 'verified', 'rejected'].includes(status)) filter.status = status;
//   if (['bank', 'upi'].includes(type)) filter.type = type;

//   const text = String(q.q ?? '').trim();
//   if (text) {
//     const rx = new RegExp(esc(text), 'i');
//     filter.$or = [
//       { holderName: rx }, { upiId: rx }, { bankName: rx },
//       { userId: { $in: await userIdsMatching(text) } },
//     ];
//   }

//   const [total, rows] = await Promise.all([
//     methods().countDocuments(filter),
//     methods().find(filter).sort({ id: -1 }).skip(skip).limit(pageSize).toArray(),
//   ]);
//   const um = await usersMap(rows.map((r) => r.userId));

//   return {
//     page, pageSize, total,
//     items: rows.map((m) => ({ ...mapMethod(m), reject_reason: m.rejectReason ?? null, user: um.get(String(m.userId)) ?? null })),
//   };
// }

// export async function adminVerifyMethod(rawId: unknown) {
//   const id = toId(rawId);
//   const r = await methods().findOneAndUpdate(
//     { id, deletedAt: null },
//     { $set: { status: 'verified', rejectReason: null, verifiedAt: new Date(), updatedAt: new Date() } },
//     { returnDocument: 'after' },
//   );
//   if (!r) throw new PayoutError(404, 'Method not found');
//   return mapMethod(r as any);
// }

// export async function adminRejectMethod(rawId: unknown, body: any) {
//   const id = toId(rawId);
//   const reason = String(body?.reason ?? '').trim();
//   if (reason.length < 3 || reason.length > 200) throw new PayoutError(400, 'Reject reason daalein (3–200 chars)');
//   const r = await methods().findOneAndUpdate(
//     { id, deletedAt: null },
//     { $set: { status: 'rejected', rejectReason: reason, updatedAt: new Date() } },
//     { returnDocument: 'after' },
//   );
//   if (!r) throw new PayoutError(404, 'Method not found');
//   return mapMethod(r as any);
// }

















import { collection, isMongoDuplicateKey, nextId, withMongoTransaction } from '../db/mongo.js';
import { decrypt, encrypt, hashValue, last4 } from '../lib/payoutSecure.js';
import { getBalance, hold, InsufficientBalance, release } from './payoutWallet.js';
import { adminApprove, adminMarkPaid, adminMarkFailed, getAmounts } from './payoutGateway.js';
export { adminApprove, adminMarkPaid };

/* ───────────── common ───────────── */

export class PayoutError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export const CFG = {
  min: Number(process.env.WITHDRAW_MIN ?? 100),
  max: Number(process.env.WITHDRAW_MAX ?? 50000),
  maxPending: Number(process.env.WITHDRAW_MAX_PENDING ?? 3),
  requireVerified: process.env.WITHDRAW_REQUIRE_VERIFIED === 'true',
  maxPerType: 5,
};

type MethodDoc = {
  id: number; userId: number | string; type: 'bank' | 'upi'; holderName: string;
  bankName?: string; accountEnc?: string; accountHash?: string; accountLast4?: string;
  ifsc?: string; upiId?: string; isDefault: boolean;
  status: 'pending' | 'verified' | 'rejected'; rejectReason?: string | null;
  deletedAt: Date | null; createdAt: Date; updatedAt: Date;
};

type WithdrawalDoc = {
  id: number; userId: number | string; methodId: number; amount: number;
  status: 'pending' | 'approved' | 'paid' | 'rejected';
  methodType: 'bank' | 'upi'; methodLabel: string;
  utr?: string | null; rejectReason?: string | null;
  processedBy?: number | string | null; processedAt?: Date | null; paidAt?: Date | null;
  createdAt: Date; updatedAt: Date;
};

const methods = () => collection<any>('payment_methods');
const withdrawals = () => collection<any>('withdrawals');

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const toId = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new PayoutError(400, 'Invalid id');
  return n;
};

const mapMethod = (m: MethodDoc) => ({
  id: String(m.id),
  type: m.type,
  holder_name: m.holderName,
  bank_name: m.bankName ?? null,
  account_number_masked: m.accountLast4 ? `••••${m.accountLast4}` : null,
  ifsc: m.ifsc ?? null,
  upi_id: m.upiId ?? null,
  is_default: m.isDefault,
  status: m.status,
  created_at: m.createdAt,
});

const mapWithdrawal = (w: WithdrawalDoc) => ({
  id: String(w.id),
  amount: w.amount,
  status: w.status,
  method_type: w.methodType,
  method_label: w.methodLabel,
  utr: w.utr ?? null,
  reject_reason: w.rejectReason ?? null,
  created_at: w.createdAt,
});


const labelOf = (m: MethodDoc) =>
  m.type === 'bank' ? `${m.bankName} •••• ${m.accountLast4}` : (m.upiId as string);

/* ───────────── validation ───────────── */

const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const UPI_RE = /^[a-z0-9.\-_]{2,256}@[a-z]{2,64}$/;

function parseNewMethod(b: any) {
  if (b?.type === 'bank') {
    const holder = String(b.holder_name ?? '').trim();
    const bank = String(b.bank_name ?? '').trim();
    const acc = String(b.account_number ?? '').trim();
    const ifsc = String(b.ifsc ?? '').trim().toUpperCase();
    if (holder.length < 3 || holder.length > 80) throw new PayoutError(400, 'Account holder ka naam sahi daalein');
    if (bank.length < 2 || bank.length > 60) throw new PayoutError(400, 'Bank ka naam sahi daalein');
    if (!/^\d{9,18}$/.test(acc)) throw new PayoutError(400, 'Account number 9–18 digit ka hona chahiye');
    if (!IFSC_RE.test(ifsc)) throw new PayoutError(400, 'Invalid IFSC code');
    return { type: 'bank' as const, holder, bank, acc, ifsc };
  }
  if (b?.type === 'upi') {
    const upi = String(b.upi_id ?? '').trim().toLowerCase();
    const holder = String(b.holder_name ?? '').trim().slice(0, 80);
    if (!UPI_RE.test(upi)) throw new PayoutError(400, 'Invalid UPI ID');
    return { type: 'upi' as const, holder, upi };
  }
  throw new PayoutError(400, 'type must be "bank" or "upi"');
}

/* ───────────── USER: payment methods ───────────── */

export async function listMethods(userId: number | string) {
  const rows = await methods()
    .find({ userId, deletedAt: null })
    .sort({ isDefault: -1, createdAt: -1 })
    .toArray();
  return { items: rows.map(mapMethod) };
}

export async function addMethod(userId: number | string, body: any) {
  const p = parseNewMethod(body);
  const existing = await methods().find({ userId, deletedAt: null }).toArray();

  if (existing.filter((m) => m.type === p.type).length >= CFG.maxPerType) {
    throw new PayoutError(400, `Maximum ${CFG.maxPerType} ${p.type === 'bank' ? 'bank accounts' : 'UPI IDs'} allowed`);
  }

  const now = new Date();
  const base = {
    id: await nextId('payment_methods'),
    userId,
    isDefault: existing.length === 0,
    status: 'pending',
    rejectReason: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  let doc: any;
  if (p.type === 'bank') {
    const hash = hashValue(`${p.acc}:${p.ifsc}`);
    if (existing.some((m) => m.accountHash === hash)) throw new PayoutError(409, 'Ye bank account pehle se added hai');
    doc = {
      ...base, type: 'bank', holderName: p.holder, bankName: p.bank,
      accountEnc: encrypt(p.acc), accountHash: hash, accountLast4: last4(p.acc), ifsc: p.ifsc,
    };
  } else {
    if (existing.some((m) => m.upiId === p.upi)) throw new PayoutError(409, 'Ye UPI ID pehle se added hai');
    doc = { ...base, type: 'upi', holderName: p.holder, upiId: p.upi };
  }

  try {
    await methods().insertOne(doc);
  } catch (e) {
    if (isMongoDuplicateKey(e)) throw new PayoutError(409, 'Already exists');
    throw e;
  }
  return mapMethod(doc);
}

export async function setDefault(userId: number | string, rawId: unknown) {
  const id = toId(rawId);
  await withMongoTransaction(async (session) => {
    const m = await methods().findOne({ id, userId, deletedAt: null }, { session });
    if (!m) throw new PayoutError(404, 'Method not found');
    await methods().updateMany({ userId }, { $set: { isDefault: false } }, { session });
    await methods().updateOne({ id }, { $set: { isDefault: true, updatedAt: new Date() } }, { session });
  });
  return { ok: true };
}


export async function removeMethod(userId: number | string, rawId: unknown) {
  const id = toId(rawId);
  await withMongoTransaction(async (session) => {
    const m = await methods().findOne({ id, userId, deletedAt: null }, { session });
    if (!m) throw new PayoutError(404, 'Method not found');

    // soft delete: withdrawal history safe rahe
    await methods().updateOne(
      { id }, { $set: { deletedAt: new Date(), isDefault: false, updatedAt: new Date() } }, { session },
    );

    if (m.isDefault) {
      const next = await methods().findOne({ userId, deletedAt: null }, { sort: { createdAt: 1 }, session });
      if (next) await methods().updateOne({ id: next.id }, { $set: { isDefault: true } }, { session });
    }
  });
  return { ok: true };
}

/* ───────────── USER: withdrawals ───────────── */

export async function listWithdrawals(userId: number | string) {
  const [balance, rows] = await Promise.all([
    getBalance(userId),
    withdrawals().find({ userId }).sort({ id: -1 }).limit(100).toArray(),
  ]);
 return { balance, ...(await getAmounts()), min_amount: CFG.min, max_amount: CFG.max, items: rows.map(mapWithdrawal) };
}

export async function requestWithdrawal(userId: number | string, body: any) {
  const amount = Number(body?.amount);
  const methodId = toId(body?.method_id);

  if (!Number.isInteger(amount)) throw new PayoutError(400, 'Amount sahi daalein');
  const { amounts } = await getAmounts();
  if (!amounts.includes(amount)) throw new PayoutError(400, 'List me se amount select karein');

  try {
    const doc = await withMongoTransaction(async (session) => {
      const m = await methods().findOne({ id: methodId, userId, deletedAt: null }, { session });
      if (!m) throw new PayoutError(404, 'Payment method not found');
      if (m.status === 'rejected') throw new PayoutError(400, 'Ye payment method reject ho chuka hai');
      if (CFG.requireVerified && m.status !== 'verified') {
        throw new PayoutError(400, 'Payment method abhi verify nahi hua hai');
      }
      const pending = await withdrawals().countDocuments({ userId, status: 'pending' }, { session });
      if (pending >= CFG.maxPending) {
        throw new PayoutError(400, `Ek time par maximum ${CFG.maxPending} pending requests allowed hain`);
      }

      const now = new Date();
      const row: WithdrawalDoc = {
        id: await nextId('withdrawals'),
        userId, methodId, amount, status: 'pending',
        methodType: m.type, methodLabel: labelOf(m),
        utr: null, rejectReason: null, processedBy: null, processedAt: null, paidAt: null,
        createdAt: now, updatedAt: now,
      };
      await withdrawals().insertOne(row, { session });
      await hold(session, userId, amount, `withdrawal:${row.id}`); // balance cut
      return row;
    });
    return mapWithdrawal(doc);
  } catch (e) {
    if (e instanceof InsufficientBalance) throw new PayoutError(400, 'Balance kam hai');
    throw e;
  }
}

/* ───────────── ADMIN helpers ───────────── */

function pageOf(q: any) {
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(q.pageSize) || 20));
  return { page, pageSize, skip: (page - 1) * pageSize };
}

async function usersMap(ids: Array<number | string>) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Map<string, any>();
  const rows = await collection<any>('users')
    .find({ $or: [{ id: { $in: uniq } }, { _id: { $in: uniq as any } }] })
    .project({ id: 1, username: 1, fullName: 1, full_name: 1, mobile: 1 })
    .toArray();
  const map = new Map<string, any>();
  rows.forEach((u: any) =>
    map.set(String(u.id ?? u._id), {
      id: u.id ?? u._id,
      username: u.username ?? null,
      full_name: u.fullName ?? u.full_name ?? null,
      mobile: u.mobile ?? null,
    }),
  );
  return map;
}

async function userIdsMatching(q: string): Promise<Array<number | string>> {
  const rx = new RegExp(esc(q), 'i');
  const rows = await collection<any>('users')
    .find({ $or: [{ username: rx }, { mobile: rx }, { fullName: rx }] })
    .project({ id: 1 }).limit(200).toArray();
  return rows.map((u: any) => u.id ?? u._id);
}

/* ───────────── ADMIN: withdrawals ───────────── */

function dayRange(q: any) {
  const r: any = {};
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(q.from ?? ''))) r.$gte = new Date(`${q.from}T00:00:00+05:30`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(q.to ?? ''))) r.$lte = new Date(`${q.to}T23:59:59.999+05:30`);
  return Object.keys(r).length ? r : undefined;
}

export async function adminListWithdrawals(q: any) {
  const { page, pageSize, skip } = pageOf(q);
  const filter: any = {};
  const status = String(q.status ?? '');
  if (['pending', 'approved', 'paid', 'rejected'].includes(status)) filter.status = status;

  const rg = dayRange(q);
  if (rg) filter.createdAt = rg;

  const text = String(q.q ?? '').trim();
  if (text) {
    const rx = new RegExp(esc(text), 'i');
    filter.$or = [{ utr: rx }, { methodLabel: rx }, { userId: { $in: await userIdsMatching(text) } }];
  }

  const [total, rows] = await Promise.all([
    withdrawals().countDocuments(filter),
    withdrawals().find(filter).sort({ id: -1 }).skip(skip).limit(pageSize).toArray(),
  ]);
  const um = await usersMap(rows.map((r) => r.userId));

  return {
    page, pageSize, total,
    items: rows.map((w) => {
      const u = um.get(String(w.userId));
      return {
        ...mapWithdrawal(w),
        user_id: w.userId,
        username: u?.username ?? null,
        method: w.methodLabel,
        reference: w.utr ?? null,
        processed_at: w.processedAt ?? null,
        gateway_status: w.gatewayStatus ?? null,
        gateway_error: w.gatewayError ?? null,
      };
    }),
  };
}

export async function adminSummary(q: any) {
  const match: any = {};
  const rg = dayRange(q);
  if (rg) match.createdAt = rg;
  const g = await withdrawals().aggregate([
    { $match: match },
    { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
  ]).toArray();
  const by = (s: string) => (g.find((x: any) => x._id === s) as any) ?? { count: 0, amount: 0 };
  const live = ['pending', 'approved', 'paid'].map(by);
  return {
    count: g.reduce((a: number, x: any) => a + x.count, 0),
    total_amount: live.reduce((a, x) => a + x.amount, 0), // rejected ko chhod kar
    pending_count: by('pending').count, pending_amount: by('pending').amount,
    approved_count: by('approved').count, approved_amount: by('approved').amount,
    paid_count: by('paid').count, paid_amount: by('paid').amount,
    rejected_count: by('rejected').count, rejected_amount: by('rejected').amount,
  };
}

/** Panel ka single endpoint: { action: 'approve' | 'reject' | 'pay', reason?, utr? } */
export async function adminStatus(adminId: number | string, rawId: unknown, body: any) {
  const a = String(body?.action ?? '');
  if (a === 'approve') return adminApprove(adminId, rawId);
  if (a === 'reject') return adminReject(adminId, rawId, body);
  if (a === 'pay') return adminMarkPaid(adminId, rawId, { utr: body?.utr ?? body?.reason });
  if (a === 'fail') return adminMarkFailed(rawId);
  throw new PayoutError(400, 'Invalid action');
}

export async function adminExportCsv(q: any) {
  const { items } = await adminListWithdrawals({ ...q, page: 1, pageSize: 100 });
  // 100+ rows ke liye seedha query chalayein
  const filter: any = {};
  if (['pending', 'approved', 'paid', 'rejected'].includes(String(q.status))) filter.status = q.status;
  const rg = dayRange(q);
  if (rg) filter.createdAt = rg;
  const rows = await withdrawals().find(filter).sort({ id: -1 }).limit(5000).toArray();
  void items;
  const cell = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['id', 'user_id', 'amount', 'status', 'method', 'utr', 'reject_reason', 'created_at'];
  const lines = rows.map((w: any) =>
    [w.id, w.userId, w.amount, w.status, w.methodLabel, w.utr, w.rejectReason, new Date(w.createdAt).toISOString()].map(cell).join(','));
  return [head.join(','), ...lines].join('\n');
}

export async function adminWithdrawalStats() {
  const g = await withdrawals().aggregate([
    { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
  ]).toArray();
  const out: Record<string, { count: number; amount: number }> = {
    pending: { count: 0, amount: 0 }, approved: { count: 0, amount: 0 },
    paid: { count: 0, amount: 0 }, rejected: { count: 0, amount: 0 },
  };
  g.forEach((r: any) => { out[r._id] = { count: r.count, amount: r.amount }; });
  return out;
}

/** Detail: yahan full (decrypted) account number milta hai, sirf payout ke liye. */
export async function adminWithdrawalDetail(adminId: number | string, rawId: unknown) {
  const id = toId(rawId);
  const w = await withdrawals().findOne({ id });
  if (!w) throw new PayoutError(404, 'Withdrawal not found');
  const m = await methods().findOne({ id: w.methodId });
  const um = await usersMap([w.userId]);

  console.info(`[AUDIT] admin=${adminId} viewed payout details withdrawal=${id}`);

  return {
    ...mapWithdrawal(w),
    user: um.get(String(w.userId)) ?? null,
    processed_by: w.processedBy ?? null,
    processed_at: w.processedAt ?? null,
    paid_at: w.paidAt ?? null,
    payout: m && {
      type: m.type,
      holder_name: m.holderName,
      bank_name: m.bankName ?? null,
      account_number: m.accountEnc ? decrypt(m.accountEnc) : null,
      ifsc: m.ifsc ?? null,
      upi_id: m.upiId ?? null,
      method_status: m.status,
    },
  };
}

export async function adminReject(adminId: number | string, rawId: unknown, body: any) {
  const id = toId(rawId);
  const reason = String(body?.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 200) throw new PayoutError(400, 'Reject reason daalein (3–200 chars)');

  const row = await withMongoTransaction(async (session) => {
    const now = new Date();
    const r = await withdrawals().findOneAndUpdate(
      { id, $or: [{ status: 'pending' }, { status: 'approved', gatewayStatus: { $in: ['failed', null] } }] },
      { $set: { status: 'rejected', rejectReason: reason, processedBy: adminId, processedAt: now, updatedAt: now } },
      { returnDocument: 'after', session },
    );
    if (!r) return null;
    await release(session, r.userId, r.amount, `withdrawal-refund:${id}`); // refund
    return r;
  });

  if (!row) await explainConflict(id);
  return mapWithdrawal(row as any);
}

async function explainConflict(id: number): Promise<never> {
  const w = await withdrawals().findOne({ id }, { projection: { status: 1 } });
  if (!w) throw new PayoutError(404, 'Withdrawal not found');
  throw new PayoutError(409, `Request already ${w.status}`);
}

/* ───────────── ADMIN: payment method verification ───────────── */

export async function adminListMethods(q: any) {
  const { page, pageSize, skip } = pageOf(q);
  const filter: any = { deletedAt: null };
  const status = String(q.status ?? '');
  const type = String(q.type ?? '');
  if (['pending', 'verified', 'rejected'].includes(status)) filter.status = status;
  if (['bank', 'upi'].includes(type)) filter.type = type;

  const text = String(q.q ?? '').trim();
  if (text) {
    const rx = new RegExp(esc(text), 'i');
    filter.$or = [
      { holderName: rx }, { upiId: rx }, { bankName: rx },
      { userId: { $in: await userIdsMatching(text) } },
    ];
  }

  const [total, rows] = await Promise.all([
    methods().countDocuments(filter),
    methods().find(filter).sort({ id: -1 }).skip(skip).limit(pageSize).toArray(),
  ]);
  const um = await usersMap(rows.map((r) => r.userId));

  return {
    page, pageSize, total,
    items: rows.map((m) => ({ ...mapMethod(m), reject_reason: m.rejectReason ?? null, user: um.get(String(m.userId)) ?? null })),
  };
}

export async function adminVerifyMethod(rawId: unknown) {
  const id = toId(rawId);
  const r = await methods().findOneAndUpdate(
    { id, deletedAt: null },
    { $set: { status: 'verified', rejectReason: null, verifiedAt: new Date(), updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!r) throw new PayoutError(404, 'Method not found');
  return mapMethod(r as any);
}

export async function adminRejectMethod(rawId: unknown, body: any) {
  const id = toId(rawId);
  const reason = String(body?.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 200) throw new PayoutError(400, 'Reject reason daalein (3–200 chars)');
  const r = await methods().findOneAndUpdate(
    { id, deletedAt: null },
    { $set: { status: 'rejected', rejectReason: reason, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!r) throw new PayoutError(404, 'Method not found');
  return mapMethod(r as any);
}