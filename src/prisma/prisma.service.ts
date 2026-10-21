import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

/** Postgres exclusion-constraint violation (double booking), surfaced through Prisma. */
export function isExclusionViolation(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return (
    text.includes('23P01') ||
    text.includes('no_overlap') ||
    text.includes('conflicting key value violates exclusion constraint')
  );
}

/**
 * Deadlock (40P01) or serialization failure (40001). Concurrent inserts into an exclusion
 * constraint can deadlock: each adds its index entry, then waits for the other to finish.
 */
export function isRetryableTxError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return text.includes('40P01') || text.includes('40001') || text.includes('deadlock detected');
}

/** Runs `fn` (a whole transaction), retrying on deadlock with a little jitter. */
export async function withTxRetry<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !isRetryableTxError(err)) throw err;
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 20 * i));
    }
  }
}
