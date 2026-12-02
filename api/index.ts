import { createApp } from '../src/app.js';
import { connectMongo } from '../src/db/mongo.js';

const app = createApp();

let mongoReady: Promise<unknown> | null = null;

export default async function handler(req: any, res: any) {
  try {
    if (!mongoReady) {
      mongoReady = connectMongo().catch((error) => {
        mongoReady = null;
        throw error;
      });
    }

    await mongoReady;

    return app(req, res);
  } catch (error) {
    console.error('Vercel API startup error:', error);

    return res.status(503).json({
      success: false,
      message: 'Backend temporarily unavailable',
    });
  }
}
