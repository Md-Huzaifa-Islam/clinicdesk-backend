import { loadEnv } from './env';

/** The exact values docker-compose.yml falls back to. */
const demo = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://clinicdesk_app:clinicdesk_app@postgres:5432/clinicdesk',
  DATABASE_MIGRATION_URL: 'postgresql://clinicdesk:clinicdesk@postgres:5432/clinicdesk',
  JWT_ACCESS_SECRET: 'dev-only-insecure-jwt-secret-change-me-0123456789',
  MASTER_KEY: '6m9uZaoiJSRpJ+UAX9FBvDnAkXFjcDZ2JNO2yCoOncc=',
  BLIND_INDEX_KEY: 'IyFPylFH/bqGWHA3QBLm+Upp/D7coS9Mr3+6FvFwzis=',
  S3_SECRET_ACCESS_KEY: 'clinicdesk-minio-secret',
  ENABLE_DEV_TOOLS: 'true',
};

const real = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://clinicdesk_app:Zq8%40long-random@db:5432/clinicdesk',
  DATABASE_MIGRATION_URL: 'postgresql://clinicdesk:Owner-9f3a-random@db:5432/clinicdesk',
  JWT_ACCESS_SECRET: 'k3Vq9xY2pL8mN4rT6wZ1aB5cD7eF0gH2jK4lM6nP8qR',
  MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
  BLIND_INDEX_KEY: Buffer.alloc(32, 9).toString('base64'),
  S3_SECRET_ACCESS_KEY: 'minio-real-secret-0b7c',
  ENABLE_DEV_TOOLS: 'false',
  COOKIE_SECURE: 'true',
  APP_URL: 'https://portal.example-clinic.com',
};

describe('loadEnv APP_MODE', () => {
  it('accepts the published compose defaults in demo mode', () => {
    const e = loadEnv({ ...demo, APP_MODE: 'demo' });
    expect(e.appMode).toBe('demo');
    expect(e.usingDevKeys).toBe(true);
    expect(e.devToolsEnabled).toBe(true);
  });

  it('defaults to production mode when NODE_ENV=production', () => {
    expect(() => loadEnv(demo)).toThrow(/APP_MODE=production/);
  });

  it('defaults to demo mode outside NODE_ENV=production', () => {
    expect(loadEnv({ ...demo, NODE_ENV: 'test' }).appMode).toBe('demo');
  });

  it('lists every unsafe setting at once', () => {
    let message = '';
    try {
      loadEnv({ ...demo, APP_MODE: 'production' });
    } catch (err) {
      message = (err as Error).message;
    }
    for (const name of [
      'JWT_ACCESS_SECRET',
      'MASTER_KEY',
      'BLIND_INDEX_KEY',
      'DATABASE_URL password',
      'DATABASE_MIGRATION_URL password',
      'S3_SECRET_ACCESS_KEY',
      'ENABLE_DEV_TOOLS',
      'COOKIE_SECURE',
      'APP_URL',
    ]) {
      expect(message).toContain(name);
    }
  });

  it('refuses a dev-placeholder JWT secret that is not the exact published one', () => {
    expect(() =>
      loadEnv({ ...real, JWT_ACCESS_SECRET: 'dev-only-something-else-entirely-0123456789' }),
    ).toThrow(/JWT_ACCESS_SECRET looks like a dev placeholder/);
  });

  it('refuses ENABLE_DEV_TOOLS=true even with real secrets', () => {
    expect(() => loadEnv({ ...real, ENABLE_DEV_TOOLS: 'true' })).toThrow(/ENABLE_DEV_TOOLS/);
  });

  it('starts with real secrets', () => {
    const e = loadEnv(real);
    expect(e.appMode).toBe('production');
    expect(e.usingDevKeys).toBe(false);
    expect(e.devToolsEnabled).toBe(false);
  });

  it('starts with KMS instead of a local master key', () => {
    const { MASTER_KEY: _unused, ...withoutMaster } = real;
    const e = loadEnv({ ...withoutMaster, KEY_PROVIDER: 'kms', KMS_KEY_ID: 'arn:aws:kms:x' });
    expect(e.KEY_PROVIDER).toBe('kms');
  });
});
