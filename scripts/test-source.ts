/**
 * Diagnose one market source.   Usage:  npx tsx scripts/test-source.ts https://example.com
 * Prints why a source fails or returns 0 markets. No DB / .env needed.
 */
import { parseMarkets } from '../src/services/market-parser.js';

const url = process.argv[2];
if (!url) { console.log('Usage: npx tsx scripts/test-source.ts https://site.com'); process.exit(1); }

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const t0 = Date.now();
try {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(15000), redirect: 'follow' });
  const html = await res.text();
  const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const hits = [...html.matchAll(/\d{3}\s*-\s*\d{1,2}\s*-\s*\d{3}|\d{3}\s*-\s*\d{1,2}(?!\d)/g)];
  const parsed = parseMarkets(html);

  console.log('────────────────────────────────────────');
  console.log('URL            :', url, res.url !== url ? `→ redirected to ${res.url}` : '');
  console.log('HTTP status    :', res.status, `(${Date.now() - t0} ms)`);
  console.log('Content-Type   :', res.headers.get('content-type'));
  console.log('Size           :', html.length, 'bytes');
  console.log('Title          :', /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1].trim().slice(0, 100) ?? '(none)');
  console.log('Blocked by CF? :', /cf-ray/i.test([...res.headers.keys()].join()) || /just a moment|attention required|cloudflare/i.test(html) ? 'POSSIBLY (Cloudflare / bot protection)' : 'no sign');
  console.log('Visible text   :', body.length, 'chars,', (html.match(/<script/gi) ?? []).length, '<script> tags');
  console.log('Result patterns in raw HTML:', hits.length, hits.length ? '' : '← none: results are probably loaded by JavaScript, or the page is blocked');
  console.log('PARSED MARKETS :', parsed.length);
  for (const m of parsed) console.log('   •', m.name.padEnd(28), (m.invalid ? 'BAD-RESULT' : m.result || 'pending').padEnd(12), m.time);
  if (hits.length && parsed.length < hits.length / 2) {
    console.log('\nParser found fewer markets than there are result patterns. Raw text around the first misses:');
    for (const h of hits.slice(0, 3)) {
      const i = body.indexOf(h[0].replace(/\s+/g, ' '));
      if (i >= 0) console.log('   …' + body.slice(Math.max(0, i - 90), i + 90) + '…');
    }
  }
} catch (e: any) {
  console.log('FAILED:', e?.name, '-', e?.message, e?.cause?.code ? `(${e.cause.code})` : '');
  console.log('Common causes: ENOTFOUND = domain dead / wrong, ETIMEDOUT = site slow or blocks your IP, certificate errors = bad SSL.');
}