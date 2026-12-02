import 'dotenv/config';
import { z } from 'zod';

const Schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),

  // MongoDB
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  MONGODB_DB: z.string().min(1, 'MONGODB_DB is required'),

  // Legacy PostgreSQL (temporary during migration)
  DATABASE_URL: z.string().optional(),

  REDIS_URL: z.string().optional(),

  JWT_USER_SECRET: z.string().min(32, 'JWT_USER_SECRET must be at least 32 characters'),
  JWT_ADMIN_SECRET: z.string().min(32, 'JWT_ADMIN_SECRET must be at least 32 characters'),

  ACCESS_TTL_SECONDS: z.coerce.number().default(900),
  USER_REFRESH_DAYS: z.coerce.number().default(30),
  ADMIN_REFRESH_DAYS: z.coerce.number().default(7),

  CORS_ORIGINS: z.string().default(''),
  TRUST_PROXY: z.coerce.number().default(0),
  BCRYPT_COST: z.coerce.number().min(4).max(15).default(12),
  APP_TIMEZONE: z.string().default('UTC'),

  OTP_PROVIDER: z.enum(['console', 'live']).default('console'),
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().optional(),

  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM: z.string().optional(),

  OTP_SENDER_NUMBER: z.preprocess(
  (value) => value === '' ? undefined : value,
  z.string()
    .trim()
    .regex(/^\+[1-9]\d{7,14}$/, 'OTP_SENDER_NUMBER must be in E.164 format')
    .optional()
),

  OTP_DEFAULT_CHANNEL: z.enum(['sms', 'whatsapp', 'auto']).default('auto'),
  OTP_DEFAULT_COUNTRY_CODE: z.string()
    .trim()
    .regex(/^\+\d{1,3}$/)
    .default('+91'),

  OTP_ALLOWED_COUNTRY_CODES: z.string().default('+91'),
  TWILIO_WHATSAPP_CONTENT_SID: z.string().optional(),

  SCHEDULER_ENABLED: z.enum(['true', 'false']).default('true'),
    MARKETS_SCRAPER_ENABLED: z.enum(['true', 'false']).default('true'),
  MARKETS_SCRAPE_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(5),
  MARKETS_SOURCES: z.string().default('https://dpboss.net.in,https://sattamatka.world,https://spboss.mobi'),
  MARKETS_DEFAULT_VISIBLE: z.enum(['true', 'false']).default('false'),
});

const parsed = Schema.safeParse(process.env);

if (!parsed.success) {
  console.error(
    'Invalid environment configuration:\n' +
    parsed.error.issues
      .map((i) => ` - ${i.path.join('.')}: ${i.message}`)
      .join('\n')
  );
  process.exit(1);
}

export const env = parsed.data;

if (env.NODE_ENV === 'production' && env.OTP_PROVIDER === 'console') {
  console.error(
    'OTP_PROVIDER=console is not allowed in production. Configure live OTP delivery.'
  );
  process.exit(1);
}

if (
  env.OTP_PROVIDER === 'live' &&
  !(env.OTP_SENDER_NUMBER || env.TWILIO_FROM)
) {
  console.warn('[otp] Live OTP is enabled but sender number is missing.');
}

try {
  new Intl.DateTimeFormat('en', {
    timeZone: env.APP_TIMEZONE,
  });
} catch {
  console.error('APP_TIMEZONE is not a valid IANA timezone');
  process.exit(1);
}