import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { env } from './config/env.js';
import { getMongo } from './db/mongo.js';
import { requireAdmin, requireUser, maintenanceGuard } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { globalLimiter } from './middleware/limits.js';
import { adminAuthPrivate, adminAuthPublic } from './routes/admin/auth.js';
import adminAdmins from './routes/admin/admins.js';
import adminGames, { predictionsRouter, roundsRouter } from './routes/admin/games.js';
import adminOps from './routes/admin/ops.js';
import adminResultsFetch from './routes/admin/results-fetch.js';
import adminSourceMonitor from './routes/admin/source-monitor.js';
import adminUsers from './routes/admin/users.js';
import appRoutes from './routes/app.js';
import authRoutes from './routes/auth.js';
import meRoutes from './routes/me.js';
import otpRoutes from './routes/otp.js';
import adminMarkets from './routes/admin/markets.js';   // imports me
import marketRoutes from './routes/markets.js';  
import { getSettings } from './services/settings.js';
import subscriptionRoutes from './routes/subscriptions.js';
import bidRoutes from './routes/bids.js';
import adminBids from './routes/admin/bids.js';
import adminSubscriptions from './routes/admin/subscriptions.js';
import pushRoutes from './routes/push.js';
import adminPush from './routes/admin/push.js';


export function createApp() {
  const app = express();

const healthCheck = (_req: any, res: any) => {
  return res.status(200).json({
    ok: true,
    success: true,
    message: 'RajDarbar Backend is running',
    status: 'online',
    service: 'rajdarbar-backend',
    environment: process.env.NODE_ENV || 'development',
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
  });
};

app.get('/', healthCheck);
// app.get('/health', healthCheck);

  app.disable('x-powered-by');
app.set(
  'trust proxy',
  env.NODE_ENV === 'production' ? 1 : env.TRUST_PROXY
);
  app.use(helmet());
  const origins = env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
  app.use(cors({ origin: origins.length ? origins : env.NODE_ENV === 'production' ? false : true, credentials: false, maxAge: 600 }));
  if (env.NODE_ENV !== 'test') app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev'));
  app.use(express.json({ limit: '100kb' }));
  app.use(globalLimiter);

  app.get('/health', async (_req, res) => {
    try { await getMongo().command({ ping: 1 }); res.json({ status: 'ok', database: 'mongodb' }); } catch { res.status(503).json({ status: 'db_unavailable' }); }
  });
  app.get('/api/v1/public/config', async (_req, res) => {
    const s = await getSettings();
    res.json({ appName: s.app_name, maintenanceMode: s.maintenance_mode, minPasswordLength: s.min_password_length, languages: ['en', 'hi'], pointsNotice: 'Virtual points are free, non-redeemable and have no cash value.' });
  });

  const v1 = express.Router();
  v1.use('/auth', maintenanceGuard, authRoutes);
  v1.use('/otp', maintenanceGuard, otpRoutes);
  v1.use('/me', maintenanceGuard, requireUser, meRoutes);
  v1.use('/push', maintenanceGuard, pushRoutes);
  v1.use('/markets', maintenanceGuard, marketRoutes); 
  v1.use('/subscriptions', subscriptionRoutes);
  v1.use('/bids', maintenanceGuard, requireUser, bidRoutes);

  const admin = express.Router();
  admin.use('/auth', adminAuthPublic);
  admin.use('/auth', adminAuthPrivate);
  admin.use(requireAdmin, async (req, _res, next) => { // force password change before anything else
    if ((req as any).mustChangePassword) return next(Object.assign(new Error('Password change required'), { status: 403 }));
    next();
  });
    admin.use('/push', adminPush);
  admin.use('/users', adminUsers);
  admin.use('/subscriptions', adminSubscriptions);
  admin.use('/games', adminGames);
  admin.use('/rounds', roundsRouter);
  admin.use('/predictions', predictionsRouter);
  admin.use('/bids', adminBids);
  admin.use('/markets', adminMarkets);   
  admin.use('/results-fetch', adminResultsFetch);
  admin.use('/source-monitor', adminSourceMonitor);
  admin.use('/', adminAdmins);
  admin.use('/', adminOps);
  v1.use('/admin', admin);
  v1.use('/', maintenanceGuard, requireUser, appRoutes); // catch-all user routes must come last
  app.use('/api/v1', v1);

  app.use(notFoundHandler);
  app.use((err: any, req: any, res: any, next: any) => {
    if (err?.message === 'Password change required') return res.status(403).json({ error: { code: 'PASSWORD_CHANGE_REQUIRED', message: 'You must change your password before continuing' } });
    errorHandler(err, req, res, next);
  });
  return app;
}