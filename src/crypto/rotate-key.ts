/**
 * Adds a new active data key; old keys stay to decrypt existing values (lazy rotation:
 * new and updated values use the new key). Runs as the schema owner:
 *   pnpm keys:rotate        (in Docker)
 */
import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { loadEnv } from '../config/env';
import { createKeyProvider } from './crypto.module';

async function main() {
  const env = loadEnv();
  const prisma = new PrismaClient({
    datasources: { db: { url: env.DATABASE_MIGRATION_URL ?? env.DATABASE_URL } },
  });
  const provider = createKeyProvider(env);
  const { wrapped } = await provider.generateDataKey();
  const id = `dk_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  await prisma.$transaction([
    prisma.dataKey.updateMany({ where: { active: true }, data: { active: false } }),
    prisma.dataKey.create({
      data: { id, wrappedKey: wrapped, wrappedBy: provider.label, active: true },
    }),
  ]);
  const total = await prisma.dataKey.count();
  console.log(
    `New active data key ${id} (${provider.label}); ${total} keys on file. Running API/worker processes switch to it within a minute.`,
  );
  await prisma.$disconnect();
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
