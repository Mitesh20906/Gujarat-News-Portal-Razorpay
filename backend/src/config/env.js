const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const { z } = require('zod');

const isTestEnv = process.env.NODE_ENV === 'test';
const envFile = isTestEnv ? '.env.test' : '.env';
const envPath = path.resolve(__dirname, '../../', envFile);

if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath, quiet: true });
}

const optionalNonEmpty = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().min(1).optional()
);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5004),
  FRONTEND_URL: z.string().url().default('http://localhost:3004'),
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (val) => val.startsWith('postgresql://') || val.startsWith('postgres://'),
      'DATABASE_URL must be a PostgreSQL connection string'
    ),
  SHADOW_DATABASE_URL: optionalNonEmpty,
  SESSION_SECRET: z
    .string()
    .min(32, 'SESSION_SECRET must be at least 32 characters'),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  RAZORPAY_KEY_ID: z
    .preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z
        .string()
        .refine(
          (val) => val.startsWith('rzp_test_'),
          'RAZORPAY_KEY_ID must be a Test Mode key starting with rzp_test_'
        )
        .optional()
    ),
  RAZORPAY_KEY_SECRET: optionalNonEmpty,
  RAZORPAY_WEBHOOK_SECRET: optionalNonEmpty,
});

function loadEnv(source = process.env) {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  const data = parsed.data;
  const normalizedFrontendUrl = data.FRONTEND_URL.replace(/\/+$/, '');
  const cookieSecure =
    data.COOKIE_SECURE !== undefined
      ? data.COOKIE_SECURE
      : data.NODE_ENV === 'production';

  return Object.freeze({
    ...data,
    FRONTEND_URL: normalizedFrontendUrl,
    COOKIE_SECURE: cookieSecure,
  });
}

function assertIsolatedTestDatabase(databaseUrl) {
  let dbName = '';
  try {
    dbName = new URL(databaseUrl).pathname.replace(/^\/+/, '');
  } catch {
    throw new Error('Invalid DATABASE_URL format.');
  }
  if (dbName !== 'media_payments_test') {
    throw new Error(
      `Refusing to run tests against database "${dbName}". Tests must use "media_payments_test".`
    );
  }
}

module.exports = {
  loadEnv,
  assertIsolatedTestDatabase,
  envSchema,
};
