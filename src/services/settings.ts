import { z } from 'zod';
import { collection } from '../db/mongo.js';
import { cached, invalidate } from '../lib/cache.js';

export const SETTING_DEFS = {
  app_name: { group: 'general', schema: z.string().trim().min(1).max(60) },
  signup_bonus_points: { group: 'general', schema: z.number().int().min(0).max(10000) },
  maintenance_mode: { group: 'general', schema: z.boolean() },
  max_login_attempts: { group: 'security', schema: z.number().int().min(3).max(20) },
  lockout_minutes: { group: 'security', schema: z.number().int().min(1).max(1440) },
  otp_ttl_minutes: { group: 'security', schema: z.number().int().min(3).max(30) },
  min_password_length: { group: 'security', schema: z.number().int().min(8).max(64) },
} as const;

export type Settings = {
  [K in keyof typeof SETTING_DEFS]: z.infer<(typeof SETTING_DEFS)[K]['schema']>;
};

const DEFAULT_SETTINGS: Settings = {
  app_name: 'Points Platform',
  signup_bonus_points: 100,
  maintenance_mode: false,
  max_login_attempts: 5,
  lockout_minutes: 15,
  otp_ttl_minutes: 10,
  min_password_length: 8,
};

type SettingDocument = {
  key: string;
  value: unknown;
};

export async function getSettings(): Promise<Settings> {
  return cached('settings', 5, async () => {
    const docs = await collection<SettingDocument>('app_settings')
      .find({}, { projection: { key: 1, value: 1 } })
      .toArray();

    const stored = Object.fromEntries(docs.map((doc) => [doc.key, doc.value]));
    const result: Record<string, unknown> = { ...DEFAULT_SETTINGS };

    for (const key of Object.keys(SETTING_DEFS) as (keyof Settings)[]) {
      const parsed = SETTING_DEFS[key].schema.safeParse(stored[key]);
      if (parsed.success) {
        result[key] = parsed.data;
      }
    }

    return result as Settings;
  });
}

export const invalidateSettings = () => invalidate('settings');
