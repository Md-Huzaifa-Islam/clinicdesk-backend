import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuditContext, type AuditTouch } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { PrismaService } from '../prisma/prisma.service';
import { ERROR_CODES, scopeFor, type Capability } from '../shared';

const CARE_LOOKBACK_MONTHS = 12;
export const BREAK_GLASS_MINUTES = 60;

export type AccessVia = 'own' | 'all' | 'nonClinical' | 'appointment' | 'assignment' | 'breakGlass';

export interface AccessGrant {
  via: AccessVia;
  /** Set when access comes from break-glass: every audit event in the grant carries it. */
  reason: string | null;
}

type TouchDetails = Omit<AuditTouch, 'patientId' | 'reason'>;

function lookbackStart(now = new Date()): Date {
  const d = new Date(now);
  d.setMonth(d.getMonth() - CARE_LOOKBACK_MONTHS);
  return d;
}

@Injectable()
export class AccessService {
  constructor(private readonly prisma: PrismaService) {}

  /** Patient-level decision for one capability (spec §3). No side effects. */
  async check(
    actor: AuthUser,
    patientId: string,
    capability: Capability,
  ): Promise<AccessGrant | null> {
    const scope = scopeFor(actor.role, capability);
    switch (scope) {
      case 'none':
        return null;
      case 'all':
        return { via: 'all', reason: null };
      case 'nonClinical':
        return { via: 'nonClinical', reason: null };
      case 'own':
        return actor.patientId === patientId ? { via: 'own', reason: null } : null;
      case 'care':
        return actor.providerId ? this.careRelationship(actor, patientId) : null;
    }
  }

  /**
   * A provider may see a patient they had an appointment with in the past 12 months or have
   * one upcoming (any status but CANCELLED), an explicit assignment, or a live break-glass grant.
   */
  async careRelationship(actor: AuthUser, patientId: string): Promise<AccessGrant | null> {
    const providerId = actor.providerId!;
    const appointment = await this.prisma.appointment.findFirst({
      where: {
        providerId,
        patientId,
        status: { not: 'CANCELLED' },
        startsAt: { gte: lookbackStart() },
      },
      select: { id: true },
    });
    if (appointment) return { via: 'appointment', reason: null };
    const assignment = await this.prisma.careAssignment.findUnique({
      where: { providerId_patientId: { providerId, patientId } },
    });
    if (assignment) return { via: 'assignment', reason: null };
    const grant = await this.prisma.breakGlassGrant.findFirst({
      where: { userId: actor.id, patientId, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (grant) return { via: 'breakGlass', reason: grant.reason };
    return null;
  }

  /**
   * Throws 403 (and records a DENIED audit event) unless the actor may use `capability` on
   * this patient. On success the access is recorded as an audit touch.
   */
  async assert(
    actor: AuthUser,
    patientId: string,
    capability: Capability,
    touch: TouchDetails,
  ): Promise<AccessGrant> {
    const grant = await this.check(actor, patientId, capability);
    if (!grant) {
      AuditContext.deny(patientId, { ...touch, reason: `denied: ${capability}` });
      if (scopeFor(actor.role, capability) === 'care') {
        throw AppException.forbidden(
          'You have no care relationship with this patient. Use emergency access if this is an emergency.',
          ERROR_CODES.NO_CARE_RELATIONSHIP,
        );
      }
      throw AppException.forbidden();
    }
    AuditContext.touch(patientId, { ...touch, reason: grant.reason });
    return grant;
  }

  /** Same decision without recording a touch (for checks before the real read). */
  async assertOnly(
    actor: AuthUser,
    patientId: string,
    capability: Capability,
    touch: TouchDetails,
  ): Promise<AccessGrant> {
    const grant = await this.check(actor, patientId, capability);
    if (!grant) {
      AuditContext.deny(patientId, { ...touch, reason: `denied: ${capability}` });
      throw scopeFor(actor.role, capability) === 'care'
        ? AppException.forbidden(
            'You have no care relationship with this patient.',
            ERROR_CODES.NO_CARE_RELATIONSHIP,
          )
        : AppException.forbidden();
    }
    return grant;
  }

  /** Patients a provider may currently see (for search and list endpoints). */
  async carePatientIds(actor: AuthUser): Promise<string[]> {
    if (!actor.providerId) return [];
    const rows = await this.prisma.$queryRaw<{ patient_id: string }[]>`
      SELECT patient_id FROM appointments
        WHERE provider_id = ${actor.providerId}::uuid AND status <> 'CANCELLED' AND starts_at >= ${lookbackStart()}
      UNION
      SELECT patient_id FROM care_assignments WHERE provider_id = ${actor.providerId}::uuid
      UNION
      SELECT patient_id FROM break_glass_grants WHERE user_id = ${actor.id}::uuid AND expires_at > now()`;
    return rows.map((r) => r.patient_id);
  }

  /** Prisma filter: patients the actor may see under `capability` (null = no restriction). */
  async patientFilter(
    actor: AuthUser,
    capability: Capability,
  ): Promise<Prisma.PatientWhereInput | null> {
    const scope = scopeFor(actor.role, capability);
    if (scope === 'all' || scope === 'nonClinical') return null;
    if (scope === 'own') return { id: actor.patientId ?? '00000000-0000-0000-0000-000000000000' };
    if (scope === 'care') return { id: { in: await this.carePatientIds(actor) } };
    return { id: '00000000-0000-0000-0000-000000000000' };
  }

  async breakGlass(actor: AuthUser, patientId: string, reason: string) {
    const patient = await this.prisma.patient.findUnique({
      where: { id: patientId },
      select: { id: true },
    });
    if (!patient) throw AppException.notFound('Patient');
    const existing = await this.careRelationship(actor, patientId);
    if (existing && existing.via !== 'breakGlass') {
      throw AppException.conflict('You already have a care relationship with this patient');
    }
    const expiresAt = new Date(Date.now() + BREAK_GLASS_MINUTES * 60_000);
    const grant = await this.prisma.breakGlassGrant.create({
      data: { id: randomUUID(), userId: actor.id, patientId, reason, expiresAt },
    });
    AuditContext.touch(patientId, {
      resource: 'Patient',
      resourceId: patientId,
      action: 'BREAK_GLASS',
      reason,
    });
    return { grantId: grant.id, expiresAt };
  }
}
