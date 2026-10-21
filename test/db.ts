import { PrismaClient } from '@prisma/client';

/** Schema owner: arranges data and resets between files. */
export const ownerDb = new PrismaClient({
  datasources: { db: { url: process.env.DATABASE_MIGRATION_URL } },
});

/** Restricted connection, identical to what the API uses at runtime. */
export const appDb = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });

const TABLES = [
  'audit_events',
  'reminder_log',
  'outbox_messages',
  'deletion_requests',
  'message_items',
  'threads',
  'recall_tasks',
  'visit_summaries',
  'encounters',
  'documents',
  'intake_submissions',
  'intake_form_templates',
  'waitlist_entries',
  'break_glass_grants',
  'care_assignments',
  'appointments',
  'provider_services',
  'services',
  'provider_hours',
  'providers',
  'patients',
  'staff_invites',
  'refresh_tokens',
  'sessions',
  'password_reset_tokens',
  'email_verification_tokens',
  'users',
  'settings',
];

/**
 * Wipes every table. The audit log and signed encounters are protected by triggers even
 * for the owner, so the reset runs with triggers disabled (superuser-only
 * `session_replication_role`), in one transaction so the setting can't leak.
 */
export async function resetDb() {
  await ownerDb.$transaction([
    ownerDb.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`),
    ownerDb.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`),
  ]);
}
