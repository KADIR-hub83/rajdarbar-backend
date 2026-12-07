import http from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectMongo, closeMongo } from './db/mongo.js';
import { closeCache } from './lib/cache.js';
import { attachWebSocket } from './ws.js';
import { startResultFetchScheduler } from './services/result-fetch-scheduler.js';
import { startMarketScraper, stopMarketScraper } from './services/market-scraper.js';
import { startBidSettler } from './services/bidSettlement.js';
import { ensureChartRateDefaults } from './services/chartRates.js';
import { startDepositReconciler } from './routes/deposits.js';
import { startRealtime, stopRealtime } from './lib/realtime.js';

async function main() {
  await connectMongo();
  startDepositReconciler();
  await ensureChartRateDefaults();
await startRealtime();

  console.log('MongoDB connected and indexes initialized');

  const server = http.createServer(createApp());
  attachWebSocket(server);

  startResultFetchScheduler();
  await startMarketScraper();
  startBidSettler();

  server.listen(env.PORT, () => {
    console.log(`API listening on :${env.PORT} (${env.NODE_ENV})`);
  });

  // Game scheduler is temporarily disabled until its PostgreSQL
  // queries have been migrated to MongoDB.
  const stop = async () => {
    console.log('Shutting down...');
    stopMarketScraper();
    server.close();
    await stopRealtime();
    await closeCache();
    await closeMongo();
    process.exit(0);
  };

  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((e) => {
  console.error('Fatal startup error', e);
  process.exit(1);
});