// Defaults for local test runs against the docker compose Postgres (5455) and MinIO (9055).
// CI overrides these through real environment variables.
const owner = process.env.TEST_DB_OWNER_URL ?? 'postgresql://clinicdesk:clinicdesk@localhost:5455';
const appPassword = process.env.APP_DB_PASSWORD ?? 'clinicdesk_app';
const host = owner.replace(/^postgresql:\/\/[^@]+@/, '');

process.env.NODE_ENV = 'test';
process.env.DATABASE_MIGRATION_URL ??= `${owner}/clinicdesk_test`;
process.env.DATABASE_URL ??= `postgresql://clinicdesk_app:${appPassword}@${host}/clinicdesk_test`;
process.env.JWT_ACCESS_SECRET ??= 'test-secret-test-secret-test-secret-123';
process.env.MASTER_KEY ??= 'dGVzdC1tYXN0ZXIta2V5LTAwMDAwMDAwMDAwMDAwMDA=';
process.env.BLIND_INDEX_KEY ??= 'dGVzdC1ibGluZC1pbmRleC1rZXktMDAwMDAwMDAwMDA=';
process.env.LOG_LEVEL ??= 'silent';
process.env.AUTH_RATE_LIMIT_PER_MINUTE ??= '10000';
process.env.S3_ENDPOINT ??= 'http://localhost:9055';
process.env.S3_PUBLIC_ENDPOINT ??= 'http://localhost:9055';
process.env.S3_BUCKET ??= 'clinicdesk-test';
process.env.S3_ACCESS_KEY_ID ??= 'clinicdesk';
process.env.S3_SECRET_ACCESS_KEY ??= 'clinicdesk-minio-secret';
process.env.SCANNER ??= 'mock';
process.env.ENABLE_DEV_TOOLS ??= 'true';
process.env.APP_URL ??= 'http://localhost:3070';
