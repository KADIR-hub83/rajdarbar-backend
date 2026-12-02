import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { collection } from '../db/mongo.js';
import { resolveRange, RangeQ } from './analytics.js';
import { z } from 'zod';

export const REPORT_TYPES = ['registrations', 'active-users', 'game-activity', 'predictions', 'points', 'coupons', 'admin-activity'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
type Col = { key: string; label: string };
export interface Report { title: string; columns: Col[]; rows: Record<string, any>[]; summary: Record<string, any>; truncated: boolean }

export const ReportQ = RangeQ.extend({ search: z.string().trim().max(100).optional(), status: z.string().max(30).optional(), format: z.enum(['json', 'csv', 'xlsx', 'pdf']).default('json') });
const MAX_ROWS = 50_000;

function reportDateBoundary(day: string, tz: string) {
  const [y, m, d] = day.split('-').map(Number);
  const target = Date.UTC(y, m - 1, d);
  let guess = target;

  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(guess));
    const get = (type: string) => Number(parts.find(x => x.type === type)?.value);
    const localAsUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    guess += target - localAsUTC;
  }
  return new Date(guess);
}

function reportDateFilter(from: string, to: string, tz: string) {
  return { $gte: reportDateBoundary(from, tz), $lt: reportDateBoundary(to, tz) };
}

function reportRegex(search?: string) {
  if (!search) return undefined;
  return new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

function reportMatchDate(value: any, from: Date, to: Date) {
  if (!value) return false;
  const d = value instanceof Date ? value : new Date(value);
  return !Number.isNaN(d.getTime()) && d >= from && d < to;
}

export async function buildReport(type: ReportType, input: z.infer<typeof ReportQ>, opts: { wide?: boolean } = {}): Promise<Report & { filters: Record<string, string> }> {
  const { from, to, tz } = resolveRange({ ...input, range: input.from && input.to ? 'custom' : input.range }, opts.wide);
  const start = reportDateBoundary(from, tz);
  const end = reportDateBoundary(new Date(Date.UTC(...to.split('-').map(Number).map((n, i) => i === 1 ? n - 1 : n) as [number, number, number]) + 86400000).toISOString().slice(0, 10), tz);
  const dateFilter = reportDateFilter(from, to, tz);
  const rx = reportRegex(input.search);
  const filters: Record<string, string> = { 'Date range': `${from} to ${to}`, Timezone: tz };
  if (input.search) filters.Search = input.search;
  if (input.status) filters.Status = input.status;

  let title = '';
  let columns: Col[] = [];
  let rows: Record<string, any>[] = [];
  let truncated = false;

  const users = collection('users');
  const predictions = collection('predictions');
  const games = collection('games');
  const results = collection('prediction_results');
  const ledger = collection('virtual_points_ledger');
  const activityDays = collection('user_activity_days');
  const coupons = collection('coupons');
  const redemptions = collection('coupon_redemptions');
  const adminLogs = collection('admin_activity_logs');
  const admins = collection('admins');
  const wallets = collection('virtual_points_accounts');

  switch (type) {
    case 'registrations': {
      title = 'User Registration Report';
      columns = [['id', 'User ID'], ['username', 'Username'], ['email', 'Email'], ['mobile', 'Mobile'], ['status', 'Status'], ['created_at', 'Registered'], ['last_active_at', 'Last active'], ['balance', 'Points']].map(([key, label]) => ({ key, label }));
      const filter: any = { deletedAt: null, createdAt: dateFilter };
      if (input.status) filter.status = input.status;
      if (rx) filter.$or = [{ username: rx }, { email: rx }, { mobile: rx }];
      let list = await users.find(filter).sort({ id: -1 }).limit(MAX_ROWS + 1).toArray();
      truncated = list.length > MAX_ROWS;
      list = list.slice(0, MAX_ROWS);
      const ids = list.map((u: any) => u.id);
      const [accounts] = await Promise.all([
        ids.length ? wallets.find({ userId: { $in: ids } }).toArray() : [],
      ]);
      const balanceMap = new Map((accounts as any[]).map((a: any) => [a.userId, a.balance]));
      rows = list.map((u: any) => ({ id: u.id, username: u.username, email: u.email, mobile: u.mobile, status: u.status, created_at: u.createdAt, last_active_at: u.lastActiveAt ?? null, balance: balanceMap.get(u.id) ?? 0 }));
      break;
    }

    case 'active-users': {
      title = 'Active Users Report';
      columns = [['user_id', 'User ID'], ['username', 'Username'], ['days_active', 'Days active'], ['minutes_in_app', 'Minutes in app'], ['last_seen', 'Last seen']].map(([key, label]) => ({ key, label }));
      const filter: any = { day: { $gte: from, $lte: to } };
      let dayDocs = await activityDays.find(filter).limit(MAX_ROWS + 1).toArray();
      truncated = dayDocs.length > MAX_ROWS;
      dayDocs = dayDocs.slice(0, MAX_ROWS);
      const ids = [...new Set(dayDocs.map((d: any) => d.userId))];
      const userDocs = ids.length ? await users.find({ id: { $in: ids }, ...(rx ? { username: rx } : {}) }).toArray() : [];
      const userMap = new Map((userDocs as any[]).map((u: any) => [u.id, u]));
      const grouped = new Map<number, { days: number; seconds: number; last: any }>();
      for (const d of dayDocs as any[]) {
        if (!userMap.has(d.userId)) continue;
        const g = grouped.get(d.userId) ?? { days: 0, seconds: 0, last: null };
        g.days++;
        g.seconds += Number(d.seconds ?? 0);
        if (d.lastSeenAt && (!g.last || new Date(d.lastSeenAt) > new Date(g.last))) g.last = d.lastSeenAt;
        grouped.set(d.userId, g);
      }
      rows = [...grouped.entries()].map(([id, g]) => ({ user_id: id, username: (userMap.get(id) as any)?.username, days_active: g.days, minutes_in_app: Math.round(g.seconds / 60), last_seen: g.last })).sort((a, b) => b.days_active - a.days_active || a.user_id - b.user_id).slice(0, MAX_ROWS);
      break;
    }

    case 'game-activity': {
      title = 'Game Activity Report';
      columns = [['game_id', 'Game ID'], ['name', 'Game'], ['status', 'Status'], ['predictions', 'Predictions'], ['players', 'Players'], ['points_staked', 'Points staked'], ['points_paid', 'Points awarded'], ['rounds_settled', 'Rounds settled']].map(([key, label]) => ({ key, label }));
      const gameFilter: any = { deletedAt: null };
      if (input.status) gameFilter.status = input.status;
      if (rx) gameFilter.name = rx;
      let gameDocs = await games.find(gameFilter).limit(MAX_ROWS + 1).toArray();
      truncated = gameDocs.length > MAX_ROWS;
      gameDocs = gameDocs.slice(0, MAX_ROWS);
      const gameIds = gameDocs.map((g: any) => g.id);
      const [predDocs, roundDocs] = await Promise.all([
        gameIds.length ? predictions.find({ gameId: { $in: gameIds }, createdAt: dateFilter }).toArray() : [],
        gameIds.length ? collection('game_rounds').find({ gameId: { $in: gameIds }, status: 'settled', settledAt: dateFilter }).toArray() : [],
      ]);
      const predRows = predDocs as any[];
      const predIds = predRows.map(p => p.id);
      const resultDocs = predIds.length ? await results.find({ predictionId: { $in: predIds }, outcome: 'won' }).toArray() : [];
      const paidByPrediction = new Map((resultDocs as any[]).map(r => [r.predictionId, Number(r.pointsAwarded ?? 0)]));
      const stats = new Map<number, any>();
      for (const g of gameDocs as any[]) stats.set(g.id, { predictions: 0, players: new Set<number>(), points_staked: 0, points_paid: 0, rounds_settled: 0 });
      for (const p of predRows) {
        const st = stats.get(p.gameId);
        if (!st) continue;
        st.predictions++;
        st.players.add(p.userId);
        st.points_staked += Number(p.pointsStaked ?? 0);
        st.points_paid += Number(paidByPrediction.get(p.id) ?? 0);
      }
      for (const round of roundDocs as any[]) if (stats.has(round.gameId)) stats.get(round.gameId).rounds_settled++;
      rows = (gameDocs as any[]).map(g => {
        const st = stats.get(g.id);
        return { game_id: g.id, name: g.name, status: g.status, predictions: st.predictions, players: st.players.size, points_staked: st.points_staked, points_paid: st.points_paid, rounds_settled: st.rounds_settled };
      }).sort((a, b) => b.predictions - a.predictions);
      break;
    }

    case 'predictions': {
      title = 'Prediction Report';
      columns = [['code', 'Prediction ID'], ['user_id', 'User ID'], ['game', 'Game'], ['type', 'Type'], ['choice', 'Choice'], ['points_staked', 'Staked'], ['status', 'Status'], ['outcome', 'Outcome'], ['points_awarded', 'Awarded'], ['created_at', 'Date']].map(([key, label]) => ({ key, label }));
      const filter: any = { createdAt: dateFilter };
      if (input.status) filter.status = input.status;
      if (rx) {
        const numericId = /^\d+$/.test(input.search ?? '') ? Number(input.search) : -1;
        filter.$or = [{ id: numericId }];
      }
      let predDocs = await predictions.find(filter).sort({ id: -1 }).limit(MAX_ROWS + 1).toArray();
      truncated = predDocs.length > MAX_ROWS;
      predDocs = predDocs.slice(0, MAX_ROWS);
      const pRows = predDocs as any[];
      const [gameDocs, userDocs, resultDocs] = await Promise.all([
        pRows.length ? games.find({ id: { $in: pRows.map(p => p.gameId) } }).toArray() : [],
        pRows.length ? users.find({ id: { $in: pRows.map(p => p.userId) } }).toArray() : [],
        pRows.length ? results.find({ predictionId: { $in: pRows.map(p => p.id) } }).toArray() : [],
      ]);
      const gameMap = new Map((gameDocs as any[]).map(g => [g.id, g]));
      const userMap = new Map((userDocs as any[]).map(u => [u.id, u]));
      const resultMap = new Map((resultDocs as any[]).map(r => [r.predictionId, r]));
      rows = pRows.filter(p => {
        if (!rx) return true;
        const g: any = gameMap.get(p.gameId);
        const u: any = userMap.get(p.userId);
        return rx.test(String(g?.name ?? '')) || rx.test(String(u?.username ?? '')) || String(p.id) === input.search;
      }).map(p => {
        const g: any = gameMap.get(p.gameId);
        const r: any = resultMap.get(p.id);
        return { code: `PRD-${String(p.id).padStart(8, '0')}`, user_id: p.userId, game: g?.name ?? '', type: p.type, choice: p.choice, points_staked: p.pointsStaked, status: p.status, outcome: r?.outcome ?? null, points_awarded: r?.pointsAwarded ?? null, created_at: p.createdAt };
      });
      break;
    }

    case 'points': {
      title = 'Virtual Points Report';
      columns = [['id', 'Entry ID'], ['user_id', 'User ID'], ['username', 'Username'], ['kind', 'Type'], ['amount', 'Amount'], ['balance_after', 'Balance after'], ['reason', 'Reason'], ['created_at', 'Date']].map(([key, label]) => ({ key, label }));
      const filter: any = { createdAt: dateFilter };
      if (input.status) filter.kind = input.status;
      let docs = await ledger.find(filter).sort({ id: -1 }).limit(MAX_ROWS + 1).toArray();
      truncated = docs.length > MAX_ROWS;
      docs = docs.slice(0, MAX_ROWS);
      const ids = [...new Set((docs as any[]).map(l => l.userId))];
      const userDocs = ids.length ? await users.find({ id: { $in: ids } }).toArray() : [];
      const userMap = new Map((userDocs as any[]).map(u => [u.id, u]));
      rows = (docs as any[]).filter(l => !rx || rx.test(String((userMap.get(l.userId) as any)?.username ?? '')) || rx.test(String(l.reason ?? ''))).map(l => ({ id: l.id, user_id: l.userId, username: (userMap.get(l.userId) as any)?.username ?? '', kind: l.kind, amount: l.amount, balance_after: l.balanceAfter, reason: l.reason, created_at: l.createdAt }));
      break;
    }

    case 'coupons': {
      title = 'Coupon Report';
      columns = [['code', 'Code'], ['username', 'User'], ['points', 'Points'], ['created_at', 'Redeemed at']].map(([key, label]) => ({ key, label }));
      let docs = await redemptions.find({ createdAt: dateFilter }).sort({ id: -1 }).limit(MAX_ROWS + 1).toArray();
      truncated = docs.length > MAX_ROWS;
      docs = docs.slice(0, MAX_ROWS);
      const cids = [...new Set((docs as any[]).map(d => d.couponId))];
      const uids = [...new Set((docs as any[]).map(d => d.userId))];
      const [couponDocs, userDocs] = await Promise.all([
        cids.length ? coupons.find({ id: { $in: cids } }).toArray() : [],
        uids.length ? users.find({ id: { $in: uids } }).toArray() : [],
      ]);
      const couponMap = new Map((couponDocs as any[]).map(c => [c.id, c]));
      const userMap = new Map((userDocs as any[]).map(u => [u.id, u]));
      rows = (docs as any[]).filter(d => {
        if (!rx) return true;
        const c: any = couponMap.get(d.couponId);
        const u: any = userMap.get(d.userId);
        return rx.test(String(c?.code ?? '')) || rx.test(String(u?.username ?? ''));
      }).map(d => ({ code: (couponMap.get(d.couponId) as any)?.code ?? '', username: (userMap.get(d.userId) as any)?.username ?? '', points: d.points, created_at: d.createdAt }));
      break;
    }

    case 'admin-activity': {
      title = 'Admin Activity Report';
      columns = [['id', 'Log ID'], ['admin', 'Admin'], ['action', 'Action'], ['target', 'Target'], ['ip', 'IP'], ['created_at', 'Date']].map(([key, label]) => ({ key, label }));
      const filter: any = { createdAt: dateFilter };
      if (input.status) filter.action = input.status;
      let docs = await adminLogs.find(filter).sort({ id: -1 }).limit(MAX_ROWS + 1).toArray();
      truncated = docs.length > MAX_ROWS;
      docs = docs.slice(0, MAX_ROWS);
      const adminIds = [...new Set((docs as any[]).map(l => l.adminId).filter((id: any) => id != null))];
      const adminDocs = adminIds.length ? await admins.find({ id: { $in: adminIds } }).toArray() : [];
      const adminMap = new Map((adminDocs as any[]).map(a => [a.id, a]));
      rows = (docs as any[]).filter(l => !rx || rx.test(String((adminMap.get(l.adminId) as any)?.name ?? 'system')) || rx.test(String(l.action ?? ''))).map(l => {
        const a: any = adminMap.get(l.adminId);
        return { id: l.id, admin: a?.name ?? 'system', action: l.action, target: l.targetType && l.targetId ? `${l.targetType}#${l.targetId}` : '', ip: l.ip, created_at: l.createdAt };
      });
      break;
    }
  }

  if (rows.length > MAX_ROWS) { rows = rows.slice(0, MAX_ROWS); truncated = true; }
  const summary: Record<string, any> = { 'Total rows': rows.length };
  const sum = (k: string) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  if (type === 'predictions') { summary['Points staked'] = sum('points_staked'); summary['Points awarded'] = sum('points_awarded'); }
  if (type === 'points') { summary['Net points'] = sum('amount'); }
  if (type === 'coupons') { summary['Points issued'] = sum('points'); }
  if (type === 'game-activity') { summary['Predictions'] = sum('predictions'); summary['Points staked'] = sum('points_staked'); summary['Points awarded'] = sum('points_paid'); }
  return { title, columns, rows, summary, truncated, filters };
}

const cell = (v: any) => v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : v ?? '';
const csvEscape = (v: any) => {
  let s = String(cell(v));
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (r: Report) => '\uFEFF' + [r.columns.map((c) => csvEscape(c.label)).join(','), ...r.rows.map((row) => r.columns.map((c) => csvEscape(row[c.key])).join(','))].join('\r\n');

export async function toXlsx(r: Report & { filters: Record<string, string> }) {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const ws = wb.addWorksheet(r.title.slice(0, 31));
  ws.addRow([r.title]).font = { bold: true, size: 14 };
  ws.addRow([`Generated: ${new Date().toISOString()}`]);
  for (const [k, v] of Object.entries(r.filters)) ws.addRow([`${k}: ${v}`]);
  ws.addRow([]);
  const head = ws.addRow(r.columns.map((c) => c.label)); head.font = { bold: true };
  for (const row of r.rows) ws.addRow(r.columns.map((c) => { const v = cell(row[c.key]); return typeof v === 'string' && /^[=+\-@]/.test(v) ? "'" + v : v; }));
  r.columns.forEach((_, i) => { ws.getColumn(i + 1).width = 18; });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function toPdf(r: Report & { filters: Record<string, string> }, generatedBy: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36, bufferPages: true, info: { Title: r.title } });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    doc.fontSize(18).font('Helvetica-Bold').text(r.title);
    doc.moveDown(0.3).fontSize(9).font('Helvetica').fillColor('#444')
      .text(`Generated: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC   |   By: ${generatedBy}`)
      .text('Filters: ' + Object.entries(r.filters).map(([k, v]) => `${k}: ${v}`).join('   |   '))
      .text('Summary: ' + Object.entries(r.summary).map(([k, v]) => `${k}: ${v}`).join('   |   '));
    if (r.truncated) doc.fillColor('#b00').text(`Output truncated to ${MAX_ROWS} rows.`);
    doc.fillColor('#000').moveDown(0.8);
    const left = doc.page.margins.left, width = doc.page.width - left - doc.page.margins.right, cw = width / r.columns.length;
    const header = () => {
      const y = doc.y; doc.font('Helvetica-Bold').fontSize(8);
      doc.rect(left, y - 2, width, 14).fill('#eeeeee').fillColor('#000');
      r.columns.forEach((c, i) => doc.text(c.label, left + i * cw + 3, y, { width: cw - 6, height: 10, ellipsis: true, lineBreak: false }));
      doc.y = y + 15; doc.font('Helvetica').fontSize(8);
    };
    header();
    if (!r.rows.length) doc.moveDown().text('No records match these filters.');
    for (const row of r.rows) {
      if (doc.y > doc.page.height - doc.page.margins.bottom - 14) { doc.addPage(); header(); }
      const y = doc.y;
      r.columns.forEach((c, i) => doc.text(String(cell(row[c.key])), left + i * cw + 3, y, { width: cw - 6, height: 10, ellipsis: true, lineBreak: false }));
      doc.y = y + 12;
    }
    const n = doc.bufferedPageRange().count;
    for (let i = 0; i < n; i++) { doc.switchToPage(i); doc.fontSize(8).fillColor('#666').text(`Page ${i + 1} of ${n}`, left, doc.page.height - 26, { width, align: 'right', lineBreak: false }); }
    doc.end();
  });
}
