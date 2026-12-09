
import 'dotenv/config';
import { z } from 'zod';

const Schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),

  // MongoDB
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  MONGODB_DB: z.string().min(1, 'MONGODB_DB is required'),

  // Legacy PostgreSQL
  DATABASE_URL: z.string().optional(),

  REDIS_URL: z.string().optional(),

  // Supabase Storage
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),

  JWT_USER_SECRET: z.string().min(32, 'JWT_USER_SECRET must be at least 32 characters'),
  JWT_ADMIN_SECRET: z.string().min(32, 'JWT_ADMIN_SECRET must be at least 32 characters'),

  ACCESS_TTL_SECONDS: z.coerce.number().default(900),
  USER_REFRESH_DAYS: z.coerce.number().default(30),
  ADMIN_REFRESH_DAYS: z.coerce.number().default(7),

  CORS_ORIGINS: z.string().default(''),
  TRUST_PROXY: z.coerce.number().default(0),
  BCRYPT_COST: z.coerce.number().min(4).max(15).default(12),
  APP_TIMEZONE: z.string().default('UTC'),

  // SMS providers
  OTP_PROVIDER: z.enum(['android', 'otpflow', 'apitxt']).default('android'),

  SMS_GATEWAY_BASE_URL: z.string().url().optional(),
  SMS_GATEWAY_API_KEY: z.string().optional(),

  OTPFLOW_BASE_URL: z.string().url().default('https://otpflow.in'),
  OTPFLOW_API_KEY: z.string().optional(),

  // APITxT Unified OTP API
  APITXT_AUTHKEY: z.string().optional(),
  APITXT_TEMPLATE_ID: z.string().optional(),

  SCHEDULER_ENABLED: z.enum(['true', 'false']).default('true'),
  MARKETS_SCRAPER_ENABLED: z.enum(['true', 'false']).default('true'),
  MARKETS_SCRAPE_INTERVAL_SECONDS: z.coerce.number().int().min(30).max(3600).default(30),

  MARKETS_SOURCES: z.string().default(
    'https://dpboss.net.in,https://sattamatka.world,https://spboss.mobi'
  ),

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

if (env.NODE_ENV === 'production') {
  if (
    env.OTP_PROVIDER === 'android' &&
    (!env.SMS_GATEWAY_BASE_URL || !env.SMS_GATEWAY_API_KEY)
  ) {
    console.error(
      'Android SMS Gateway is required. Configure SMS_GATEWAY_BASE_URL and SMS_GATEWAY_API_KEY.'
    );
    process.exit(1);
  }

  if (
    env.OTP_PROVIDER === 'otpflow' &&
    !env.OTPFLOW_API_KEY
  ) {
    console.error(
      'OTPFLOW_API_KEY is required when OTP_PROVIDER=otpflow.'
    );
    process.exit(1);
  }

  if (
    env.OTP_PROVIDER === 'apitxt' &&
    !env.APITXT_AUTHKEY
  ) {
    console.error(
      'APITXT_AUTHKEY is required when OTP_PROVIDER=apitxt.'
    );
    process.exit(1);
  }
}

try {
  new Intl.DateTimeFormat('en', {
    timeZone: env.APP_TIMEZONE,
  });
} catch {
  console.error('APP_TIMEZONE is not a valid IANA timezone');
  process.exit(1);
}
