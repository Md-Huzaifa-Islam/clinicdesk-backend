import type { AuditAction, AuditOutcome } from '@prisma/client';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AuthUser } from '../common/request-context';

export interface AuditTouch {
  patientId: string | null;
  resource?: string;
  resourceId?: string | null;
  fields?: string[];
  action?: AuditAction;
  outcome?: AuditOutcome;
  reason?: string | null;
}

interface RequestStore {
  actor?: AuthUser;
  ip: string | null;
  userAgent: string | null;
  touches: AuditTouch[];
  denied: AuditTouch[];
}

const storage = new AsyncLocalStorage<RequestStore>();

/**
 * Per-request record of the PHI a handler actually touched. Services call `touch()` for
 * every patient record they return or change; `AccessService` calls `deny()` on refusals.
 * The audit interceptor turns these into hash-chained `audit_events` rows.
 */
export const AuditContext = {
  run<T>(init: { ip: string | null; userAgent: string | null }, fn: () => T): T {
    return storage.run({ ...init, touches: [], denied: [] }, fn);
  },

  store(): RequestStore | undefined {
    return storage.getStore();
  },

  setActor(actor: AuthUser) {
    const store = storage.getStore();
    if (store) store.actor = actor;
  },

  touch(patientId: string | null, details: Omit<AuditTouch, 'patientId'> = {}) {
    storage.getStore()?.touches.push({ patientId, ...details });
  },

  /** One touch per patient for list endpoints (a calendar week touches each patient once). */
  touchMany(patientIds: Iterable<string>, details: Omit<AuditTouch, 'patientId'> = {}) {
    const store = storage.getStore();
    if (!store) return;
    for (const patientId of new Set(patientIds)) store.touches.push({ patientId, ...details });
  },

  deny(patientId: string | null, details: Omit<AuditTouch, 'patientId'> = {}) {
    storage.getStore()?.denied.push({ patientId, ...details, outcome: 'DENIED' });
  },

  /** Takes the recorded touches (so a flush can't write them twice). */
  drain(): { touches: AuditTouch[]; denied: AuditTouch[] } {
    const store = storage.getStore();
    if (!store) return { touches: [], denied: [] };
    const out = { touches: store.touches, denied: store.denied };
    store.touches = [];
    store.denied = [];
    return out;
  },
};
