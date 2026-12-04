import { connectMongo, closeMongo } from './db/mongo.js';
import { closeCache } from './lib/cache.js';
import { startMarketScraper, stopMarketScraper } from './services/market-scraper.js';

async function main() {
  await connectMongo();

  console.log('[worker] MongoDB connected');
  await startMarketScraper();
  console.log('[worker] market scheduler started');
}

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log('[worker] shutting down');
  stopMarketScraper();

  await closeCache();
  await closeMongo();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

main().catch((error) => {
  console.error('[worker] startup failed', error);
  process.exit(1);
});
