import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

/** 32 random bytes, base64 encoded. */
const key32 = (name: string) =>
  z
    .string()
    .refine(
      (v) => Buffer.from(v, 'base64').length === 32,
      `${name} must be 32 bytes, base64 encoded`,
    );

/** The published defaults from docker-compose.yml. Using them outside a demo is reported loudly. */
export const DEV_KEY_FINGERPRINTS = new Set([
  '6m9uZaoiJSRpJ+UAX9FBvDnAkXFjcDZ2JNO2yCoOncc=',
  'IyFPylFH/bqGWHA3QBLm+Upp/D7coS9Mr3+6FvFwzis=',
]);

/**
 * Every secret value published in docker-compose.yml / .env.example / CI. Refused in production
 * mode (passwords are compared after extracting them from connection URLs).
 */
export const DEV_DEFAULT_SECRETS = new Set([
  ...DEV_KEY_FINGERPRINTS,
  'dev-only-insecure-jwt-secret-change-me-0123456789',
  'clinicdesk',
  'clinicdesk_app',
  'clinicdesk-minio-secret',
]);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /**
   * `demo` keeps the zero-config docker compose experience (published dev keys, dev tools).
   * `production` refuses to start with any of those. Defaults to `production` when
   * NODE_ENV=production, so the image is strict unless the demo compose file opts out.
   */
  APP_MODE: z.enum(['demo', 'production']).optional(),
  PORT: z.coerce.number().int().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().url(),
  /** Schema owner: migrations, seed, key rotation. Optional for the API itself. */
  DATABASE_MIGRATION_URL: z.string().url().optional(),

  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  REFRESH_TOKEN_TTL_HOURS: z.coerce.number().int().positive().default(12),
  STAFF_IDLE_TIMEOUT_MINUTES: z.coerce.number().int().positive().default(15),
  PATIENT_IDLE_TIMEOUT_MINUTES: z.coerce.number().int().positive().default(30),
  COOKIE_SECURE: bool.default('false'),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(20),
  LOCKOUT_THRESHOLD: z.coerce.number().int().positive().default(5),
  LOCKOUT_MINUTES: z.coerce.number().int().positive().default(15),

  /** Key-encryption key for the local KeyProvider (envelope encryption). */
  MASTER_KEY: key32('MASTER_KEY').optional(),
  /** HMAC key for blind indexes (email, phone, DOB). Separate from the encryption keys. */
  BLIND_INDEX_KEY: key32('BLIND_INDEX_KEY'),
  KEY_PROVIDER: z.enum(['local', 'kms']).default('local'),
  KMS_KEY_ID: z.string().optional(),
  AWS_REGION: z.string().optional(),

  APP_URL: z.string().url().default('http://localhost:3070'),
  CORS_ORIGINS: z.string().default('http://localhost:3070'),
  TRUST_PROXY: bool.default('true'),

  S3_ENDPOINT: z.string().optional(),
  /** Endpoint the browser uses for pre-signed URLs (MinIO's host port in dev). */
  S3_PUBLIC_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('clinicdesk'),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  PRESIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(300),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(10),

  SCANNER: z.enum(['mock', 'clamav']).default('mock'),
  CLAMAV_HOST: z.string().default('clamav'),
  CLAMAV_PORT: z.coerce.number().int().default(3310),

  NOTIFY_PROVIDER: z.enum(['mock', 'smtp']).optional(),
  SMTP_URL: z.string().optional(),
  EMAIL_FROM: z.string().default('Riverside Family Health <no-reply@clinicdesk.dev>'),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM: z.string().optional(),

  VIDEO_PROVIDER: z.enum(['mock', 'daily']).optional(),
  DAILY_API_KEY: z.string().optional(),
  DAILY_DOMAIN: z.string().optional(),

  /** Dev outbox, TOTP helper for seeded accounts. Never enable in a real deployment. */
  ENABLE_DEV_TOOLS: bool.optional(),
  WORKER_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
});

export type Env = z.infer<typeof envSchema> & {
  appMode: 'demo' | 'production';
  notifyProvider: 'mock' | 'smtp';
  smsProvider: 'mock' | 'twilio';
  videoProvider: 'mock' | 'daily';
  devToolsEnabled: boolean;
  usingDevKeys: boolean;
  corsOrigins: string[];
};

let cached: Env | undefined;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // Treat empty strings (e.g. `DAILY_API_KEY=` in .env) as unset.
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const e = parsed.data;
  if (e.KEY_PROVIDER === 'local' && !e.MASTER_KEY) {
    throw new Error(
      'Invalid environment configuration:\n  - MASTER_KEY: required when KEY_PROVIDER=local',
    );
  }
  if (e.KEY_PROVIDER === 'kms' && !e.KMS_KEY_ID) {
    throw new Error(
      'Invalid environment configuration:\n  - KMS_KEY_ID: required when KEY_PROVIDER=kms',
    );
  }
  const appMode = e.APP_MODE ?? (e.NODE_ENV === 'production' ? 'production' : 'demo');
  const devToolsEnabled = e.ENABLE_DEV_TOOLS ?? e.NODE_ENV !== 'production';
  if (appMode === 'production') {
    const problems = productionProblems(e, devToolsEnabled);
    if (problems.length > 0) {
      throw new Error(
        `Refusing to start in APP_MODE=production:\n${problems.map((p) => `  - ${p}`).join('\n')}\n` +
          'Set real values (see docker-compose.prod.yml), or APP_MODE=demo for a local demo.',
      );
    }
  }
  return {
    ...e,
    appMode,
    // Real providers switch on only when their keys are present.
    notifyProvider: e.NOTIFY_PROVIDER ?? (e.SMTP_URL ? 'smtp' : 'mock'),
    smsProvider: e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && e.TWILIO_FROM ? 'twilio' : 'mock',
    videoProvider: e.VIDEO_PROVIDER ?? (e.DAILY_API_KEY ? 'daily' : 'mock'),
    devToolsEnabled,
    usingDevKeys:
      (e.MASTER_KEY !== undefined && DEV_KEY_FINGERPRINTS.has(e.MASTER_KEY)) ||
      DEV_KEY_FINGERPRINTS.has(e.BLIND_INDEX_KEY),
    corsOrigins: e.CORS_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  };
}

function urlPassword(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return decodeURIComponent(new URL(url).password) || undefined;
  } catch {
    return undefined;
  }
}

/** Everything that makes a configuration unsafe for real data. Empty means OK. */
function productionProblems(e: z.infer<typeof envSchema>, devToolsEnabled: boolean): string[] {
  const problems: string[] = [];
  const published = (name: string, value: string | undefined) => {
    if (value !== undefined && DEV_DEFAULT_SECRETS.has(value)) {
      problems.push(`${name} is a published dev default`);
    }
  };
  published('JWT_ACCESS_SECRET', e.JWT_ACCESS_SECRET);
  if (e.JWT_ACCESS_SECRET.startsWith('dev-only')) {
    problems.push('JWT_ACCESS_SECRET looks like a dev placeholder');
  }
  published('MASTER_KEY', e.MASTER_KEY);
  published('BLIND_INDEX_KEY', e.BLIND_INDEX_KEY);
  published('DATABASE_URL password', urlPassword(e.DATABASE_URL));
  published('DATABASE_MIGRATION_URL password', urlPassword(e.DATABASE_MIGRATION_URL));
  published('S3_SECRET_ACCESS_KEY', e.S3_SECRET_ACCESS_KEY);
  if (devToolsEnabled) problems.push('ENABLE_DEV_TOOLS must be false (dev outbox, TOTP helper)');
  if (!e.COOKIE_SECURE) problems.push('COOKIE_SECURE must be true');
  if (!e.APP_URL.startsWith('https://')) problems.push('APP_URL must be an https:// URL');
  return problems;
}

export function env(): Env {
  cached ??= loadEnv();
  return cached;
}

export const ENV = Symbol('ENV');
