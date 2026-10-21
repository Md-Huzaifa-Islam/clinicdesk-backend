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
