import { Injectable } from '@nestjs/common';
import {
  Prisma,
  type AuditAction,
  type AuditEvent,
  type AuditOutcome,
  type Role,
} from '@prisma/client';
import type { AuthUser } from '../common/request-context';
import { PrismaService, type Tx } from '../prisma/prisma.service';
import type { z } from 'zod';
import type { auditQuerySchema } from '../shared';
import { chainHash, GENESIS_HASH, type ChainFields } from './hash-chain';

/** Serialises appends so each row's prev_hash is the true previous row. */
const CHAIN_LOCK = 0x636c696e; // "clin"

export interface AuditInput {
  actorId?: string | null;
  actorRole?: Role | null;
  actorName?: string | null;
  patientId?: string | null;
  resource: string;
  resourceId?: string | null;
  action: AuditAction;
  outcome?: AuditOutcome;
  fields?: string[];
  ip?: string | null;
  userAgent?: string | null;
  reason?: string | null;
  /** Defaults to now; the seed back-dates historic events. */
  at?: Date;
}

export interface ChainReport {
  ok: boolean;
  checked: number;
  headId: string | null;
  headHash: string;
  firstBrokenId?: string;
  problem?: string;
}

export type AuditQuery = z.infer<typeof auditQuerySchema>;

export function actorFields(user: AuthUser | undefined) {
  return {
    actorId: user?.id ?? null,
    actorRole: user?.role ?? null,
    actorName: user?.name ?? null,
  };
}

function toChainFields(e: AuditInput, at: Date): ChainFields {
  return {
    at,
    actorId: e.actorId ?? null,
    actorRole: e.actorRole ?? null,
    actorName: e.actorName ?? null,
    patientId: e.patientId ?? null,
    resource: e.resource,
    resourceId: e.resourceId ?? null,
    action: e.action,
    outcome: e.outcome ?? 'ALLOWED',
    fields: e.fields ?? [],
    ip: e.ip ?? null,
    userAgent: e.userAgent ? e.userAgent.slice(0, 300) : null,
    reason: e.reason ?? null,
  };
}

function rowToChainFields(r: AuditEvent): ChainFields {
  return {
    at: r.at,
    actorId: r.actorId,
    actorRole: r.actorRole,
    actorName: r.actorName,
    patientId: r.patientId,
    resource: r.resource,
    resourceId: r.resourceId,
    action: r.action,
    outcome: r.outcome,
    fields: r.fields,
    ip: r.ip,
    userAgent: r.userAgent,
    reason: r.reason,
  };
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  /** Appends events to the hash chain, in order, in one transaction. */
  async append(events: AuditInput[], tx?: Tx): Promise<void> {
    if (events.length === 0) return;
    const run = async (t: Tx) => {
      await t.$executeRaw`SELECT pg_advisory_xact_lock(${CHAIN_LOCK})`;
      const last = await t.auditEvent.findFirst({
        orderBy: { id: 'desc' },
        select: { hash: true },
      });
      let prev = last?.hash ?? GENESIS_HASH;
      const now = new Date();
      const rows: Prisma.AuditEventCreateManyInput[] = events.map((e) => {
        const fields = toChainFields(e, e.at ?? now);
        const hash = chainHash(prev, fields);
        const row = { ...fields, prevHash: prev, hash };
        prev = hash;
        return row;
      });
      // One INSERT … VALUES statement: ids are assigned in array order.
      await t.auditEvent.createMany({ data: rows });
    };
    if (tx) await run(tx);
    else await this.prisma.$transaction(run, { maxWait: 10_000, timeout: 30_000 });
  }

  /** Recomputes every hash from the genesis; reports the first row that doesn't match. */
  async verifyChain(): Promise<ChainReport> {
    let prev = GENESIS_HASH;
    let cursor: bigint | undefined;
    let checked = 0;
    let headId: string | null = null;
    for (;;) {
      const batch = await this.prisma.auditEvent.findMany({
        where: cursor ? { id: { gt: cursor } } : undefined,
        orderBy: { id: 'asc' },
        take: 2000,
      });
      if (batch.length === 0) break;
      for (const row of batch) {
        if (row.prevHash !== prev) {
          return {
            ok: false,
            checked,
            headId,
            headHash: prev,
            firstBrokenId: row.id.toString(),
            problem: 'prev_hash does not match the previous row (row removed or reordered)',
          };
        }
        const expected = chainHash(prev, rowToChainFields(row));
        if (expected !== row.hash) {
          return {
            ok: false,
            checked,
            headId,
            headHash: prev,
            firstBrokenId: row.id.toString(),
            problem: 'row contents do not match its hash (row modified)',
          };
        }
        prev = row.hash;
        headId = row.id.toString();
        checked++;
      }
      cursor = batch[batch.length - 1].id;
    }
    return { ok: true, checked, headId, headHash: prev };
  }

  private where(q: Partial<AuditQuery>): Prisma.AuditEventWhereInput {
    return {
      ...(q.patientId ? { patientId: q.patientId } : {}),
      ...(q.actor ? { actorId: q.actor } : {}),
      ...(q.action ? { action: q.action } : {}),
      ...(q.outcome ? { outcome: q.outcome } : {}),
      ...(q.resource ? { resource: q.resource } : {}),
      ...(q.from || q.to
        ? {
            at: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lte: new Date(q.to) } : {}),
            },
          }
        : {}),
    };
  }

  async list(q: AuditQuery) {
    const rows = await this.prisma.auditEvent.findMany({
      where: { ...this.where(q), ...(q.cursor ? { id: { lt: BigInt(q.cursor) } } : {}) },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(serialize),
      nextCursor: rows.length > q.limit ? page[page.length - 1].id.toString() : null,
    };
  }

  async *csvRows(q: AuditQuery): AsyncGenerator<string> {
    yield 'id,at,actor_id,actor_role,actor_name,patient_id,resource,resource_id,action,outcome,fields,ip,user_agent,reason,hash\n';
    let cursor: bigint | undefined;
    for (;;) {
      const batch = await this.prisma.auditEvent.findMany({
        where: { ...this.where(q), ...(cursor ? { id: { lt: cursor } } : {}) },
        orderBy: { id: 'desc' },
        take: 1000,
      });
      if (batch.length === 0) return;
      for (const r of batch) {
        yield [
          r.id.toString(),
          r.at.toISOString(),
          r.actorId,
          r.actorRole,
          r.actorName,
          r.patientId,
          r.resource,
          r.resourceId,
          r.action,
          r.outcome,
          r.fields.join(';'),
          r.ip,
          r.userAgent,
          r.reason,
          r.hash,
        ]
          .map(csvCell)
          .join(',') + '\n';
      }
      cursor = batch[batch.length - 1].id;
    }
  }

  /** The patient-facing view: who touched my record, excluding my own activity. */
  async accessHistory(patientId: string, userId: string, limit = 200) {
    const rows = await this.prisma.auditEvent.findMany({
      where: { patientId, NOT: { actorId: userId }, outcome: 'ALLOWED' },
      orderBy: { id: 'desc' },
      take: limit,
    });
    return rows.map((r) => ({
      id: r.id.toString(),
      at: r.at,
      actorName: r.actorName ?? 'System',
      actorRole: r.actorRole,
      resource: r.resource,
      action: r.action,
      fields: r.fields,
      breakGlass: r.action === 'BREAK_GLASS' || r.reason !== null,
      reason: r.reason,
    }));
  }
}

export function serialize(r: AuditEvent) {
  return { ...r, id: r.id.toString() };
}

function csvCell(v: string | null): string {
  if (v === null) return '';
  // Neutralise spreadsheet formula injection, then quote.
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) || safe !== v ? `"${safe.replace(/"/g, '""')}"` : safe;
}
