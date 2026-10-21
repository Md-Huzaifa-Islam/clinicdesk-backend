import type { AuditAction, AuditOutcome, Role } from '@prisma/client';
import { createHash } from 'node:crypto';

export const GENESIS_HASH = '0'.repeat(64);

export interface ChainFields {
  at: Date;
  actorId: string | null;
  actorRole: Role | null;
  actorName: string | null;
  patientId: string | null;
  resource: string;
  resourceId: string | null;
  action: AuditAction;
  outcome: AuditOutcome;
  fields: string[];
  ip: string | null;
  userAgent: string | null;
  reason: string | null;
}

/** The exact bytes that are hashed: a fixed-order JSON array, so key order can't drift. */
export function canonical(e: ChainFields): string {
  return JSON.stringify([
    e.at.toISOString(),
    e.actorId,
    e.actorRole,
    e.actorName,
    e.patientId,
    e.resource,
    e.resourceId,
    e.action,
    e.outcome,
    e.fields,
    e.ip,
    e.userAgent,
    e.reason,
  ]);
}

/** hash_n = sha256(hash_{n-1} || "|" || canonical(row_n)) */
export function chainHash(prevHash: string, e: ChainFields): string {
  return createHash('sha256')
    .update(`${prevHash}|${canonical(e)}`)
    .digest('hex');
}
