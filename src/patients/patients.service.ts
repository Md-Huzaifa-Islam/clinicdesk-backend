import { Injectable } from '@nestjs/common';
import type { Patient, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { AccessService } from '../access/access.service';
import { AuditContext } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import type {
  addressSchema,
  createPatientSchema,
  emergencyContactSchema,
  insuranceSchema,
  profileUpdateSchema,
} from '../shared';

type Address = z.infer<typeof addressSchema>;
type Insurance = z.infer<typeof insuranceSchema>;
type EmergencyContact = z.infer<typeof emergencyContactSchema>;

export const DEMOGRAPHIC_FIELDS = [
  'name',
  'dob',
  'phone',
  'address',
  'insurance',
  'emergencyContact',
];

export interface Demographics {
  id: string;
  firstName: string;
  lastName: string;
  dob: string;
  phone: string | null;
  email: string | null;
  address: Address | null;
  insurance: Insurance | null;
  emergencyContact: EmergencyContact | null;
  hasPortalAccount: boolean;
  createdAt: Date;
}

/** Search input: an email, a phone number, a date of birth, or name prefixes (any order). */
export function parseSearch(q: string): {
  email?: string;
  phone?: string;
  dob?: string;
  names: string[];
} {
  const out: { email?: string; phone?: string; dob?: string; names: string[] } = { names: [] };
  // Phone numbers contain spaces and brackets ("(555) 010-2030"), so find them before splitting.
  let rest = q.trim();
  const email = rest.match(/\S+@\S+/);
  if (email) {
    out.email = email[0];
    rest = rest.replace(email[0], ' ');
  }
  const phone = rest.match(/\+?\(?\d[\d\s().-]{8,}\d/);
  if (phone && phone[0].replace(/\D/g, '').length >= 10) {
    out.phone = phone[0];
    rest = rest.replace(phone[0], ' ');
  }
  for (const raw of rest.split(/[\s,]+/).filter(Boolean)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) out.dob = raw;
    else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(raw)) {
      const [m, d, y] = raw.split('/');
      out.dob = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    } else out.names.push(raw.replace(/[%_\\]/g, ''));
  }
  return out;
}

@Injectable()
export class PatientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly access: AccessService,
  ) {}

  async demographics(
    p: Patient & { user?: { id: string; emailEnc: string } | null },
  ): Promise<Demographics> {
    return {
      id: p.id,
      firstName: p.firstName,
      lastName: p.lastName,
      dob: await this.crypto.decrypt('Patient', 'dob', p.id, p.dobEnc),
      phone: await this.crypto.decryptOptional('Patient', 'phone', p.id, p.phoneEnc),
      email: p.user ? await this.crypto.decrypt('User', 'email', p.user.id, p.user.emailEnc) : null,
      address: (await this.crypto.decryptJsonOptional(
        'Patient',
        'address',
        p.id,
        p.addressEnc,
      )) as Address | null,
      insurance: (await this.crypto.decryptJsonOptional(
        'Patient',
        'insurance',
        p.id,
        p.insuranceEnc,
      )) as Insurance | null,
      emergencyContact: (await this.crypto.decryptJsonOptional(
        'Patient',
        'emergencyContact',
        p.id,
        p.emergencyContactEnc,
      )) as EmergencyContact | null,
      hasPortalAccount: Boolean(p.userId),
      createdAt: p.createdAt,
    };
  }

  private async load(patientId: string) {
    const p = await this.prisma.patient.findUnique({
      where: { id: patientId },
      include: { user: { select: { id: true, emailEnc: true, deletedAt: true } } },
    });
    if (!p) throw AppException.notFound('Patient');
    return p;
  }

  async getProfile(actor: AuthUser, patientId: string) {
    await this.access.assert(actor, patientId, 'demographics.read', {
      resource: 'Patient',
      resourceId: patientId,
      fields: DEMOGRAPHIC_FIELDS,
    });
    return this.demographics(await this.load(patientId));
  }

  async updateProfile(
    actor: AuthUser,
    patientId: string,
    input: z.infer<typeof profileUpdateSchema>,
  ) {
    const changed = Object.keys(input).filter((k) => input[k as keyof typeof input] !== undefined);
    await this.access.assert(actor, patientId, 'demographics.write', {
      resource: 'Patient',
      resourceId: patientId,
      fields: changed,
    });
    await this.load(patientId);
    const data: Prisma.PatientUpdateInput = {};
    if (input.firstName) data.firstName = input.firstName;
    if (input.lastName) data.lastName = input.lastName;
    if (input.dob) {
      data.dobEnc = this.crypto.encrypt('Patient', 'dob', patientId, input.dob);
      data.dobBlindIdx = this.crypto.blindIndex('dob', input.dob);
    }
    if (input.phone !== undefined) {
      data.phoneEnc = this.crypto.encryptOptional('Patient', 'phone', patientId, input.phone);
      data.phoneBlindIdx = input.phone ? this.crypto.blindIndex('phone', input.phone) : null;
    }
    if (input.address !== undefined)
      data.addressEnc = this.crypto.encryptOptional('Patient', 'address', patientId, input.address);
    if (input.insurance !== undefined)
      data.insuranceEnc = this.crypto.encryptOptional(
        'Patient',
        'insurance',
        patientId,
        input.insurance,
      );
    if (input.emergencyContact !== undefined) {
      data.emergencyContactEnc = this.crypto.encryptOptional(
        'Patient',
        'emergencyContact',
        patientId,
        input.emergencyContact,
      );
    }
    const updated = await this.prisma.patient.update({
      where: { id: patientId },
      data,
      include: { user: { select: { id: true, emailEnc: true } } },
    });
    if ((input.firstName || input.lastName) && updated.userId) {
      await this.prisma.user.update({
        where: { id: updated.userId },
        data: { name: `${updated.firstName} ${updated.lastName}` },
      });
    }
    return this.demographics(updated);
  }

  /** Front desk registers a phone or walk-in patient (no portal account). */
  async create(input: z.infer<typeof createPatientSchema>) {
    const id = randomUUID();
    const patient = await this.prisma.patient.create({
      data: {
        id,
        firstName: input.firstName,
        lastName: input.lastName,
        dobEnc: this.crypto.encrypt('Patient', 'dob', id, input.dob),
        dobBlindIdx: this.crypto.blindIndex('dob', input.dob),
        phoneEnc: this.crypto.encryptOptional('Patient', 'phone', id, input.phone),
        phoneBlindIdx: input.phone ? this.crypto.blindIndex('phone', input.phone) : null,
      },
    });
    AuditContext.touch(id, { resourceId: id, fields: ['name', 'dob', 'phone'] });
    return this.demographics({ ...patient, user: null });
  }

  /**
   * Front-desk search. Encrypted fields are matched through their blind index (exact match
   * on email, phone, DOB); names by prefix. Providers only find patients in their care.
   */
  async search(actor: AuthUser, q: string, limit: number) {
    const parsed = parseSearch(q);
    const and: Prisma.PatientWhereInput[] = [];
    if (parsed.email)
      and.push({ user: { emailBlindIdx: this.crypto.blindIndex('email', parsed.email) } });
    if (parsed.phone) and.push({ phoneBlindIdx: this.crypto.blindIndex('phone', parsed.phone) });
    if (parsed.dob) and.push({ dobBlindIdx: this.crypto.blindIndex('dob', parsed.dob) });
    for (const name of parsed.names) {
      and.push({
        OR: [
          { lastName: { startsWith: name, mode: 'insensitive' } },
          { firstName: { startsWith: name, mode: 'insensitive' } },
        ],
      });
    }
    const scope = await this.access.patientFilter(actor, 'patients.search');
    if (scope) and.push(scope);
    and.push({ OR: [{ userId: null }, { user: { deletedAt: null } }] });

    const rows = await this.prisma.patient.findMany({
      where: { AND: and },
      orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
      take: limit,
      include: {
        appointments: {
          where: { startsAt: { gte: new Date() }, status: { in: ['BOOKED', 'CHECKED_IN'] } },
          orderBy: { startsAt: 'asc' },
          take: 1,
          select: { id: true, startsAt: true, providerId: true },
        },
      },
    });
    AuditContext.touchMany(
      rows.map((r) => r.id),
      { fields: ['name', 'dob', 'phone'] },
    );
    return Promise.all(
      rows.map(async (r) => {
        const phone = await this.crypto.decryptOptional('Patient', 'phone', r.id, r.phoneEnc);
        return {
          id: r.id,
          firstName: r.firstName,
          lastName: r.lastName,
          dob: await this.crypto.decrypt('Patient', 'dob', r.id, r.dobEnc),
          phoneLast4: phone ? phone.replace(/\D/g, '').slice(-4) : null,
          hasPortalAccount: Boolean(r.userId),
          nextAppointment: r.appointments[0] ?? null,
        };
      }),
    );
  }

  /** Chart header: demographics + how the caller has access (care, assignment, break-glass). */
  async chart(actor: AuthUser, patientId: string) {
    const grant = await this.access.assert(actor, patientId, 'demographics.read', {
      resource: 'Patient',
      resourceId: patientId,
      fields: DEMOGRAPHIC_FIELDS,
    });
    const p = await this.load(patientId);
    const [demographics, careTeam, breakGlass] = await Promise.all([
      this.demographics(p),
      this.prisma.careAssignment.findMany({
        where: { patientId },
        include: { provider: { select: { id: true, displayName: true } } },
      }),
      grant.via === 'breakGlass'
        ? this.prisma.breakGlassGrant.findFirst({
            where: { userId: actor.id, patientId, expiresAt: { gt: new Date() } },
            orderBy: { createdAt: 'desc' },
          })
        : null,
    ]);
    return {
      ...demographics,
      access: { via: grant.via, breakGlassExpiresAt: breakGlass?.expiresAt ?? null },
      careTeam: careTeam.map((c) => ({
        providerId: c.provider.id,
        name: c.provider.displayName,
        reason: c.reason,
      })),
    };
  }

  async assignCare(actor: AuthUser, patientId: string, providerId: string, reason: string) {
    await this.load(patientId);
    const provider = await this.prisma.provider.findUnique({ where: { id: providerId } });
    if (!provider) throw AppException.notFound('Provider');
    const row = await this.prisma.careAssignment.upsert({
      where: { providerId_patientId: { providerId, patientId } },
      create: { providerId, patientId, reason, createdById: actor.id },
      update: { reason },
    });
    AuditContext.touch(patientId, {
      resource: 'CareAssignment',
      resourceId: row.id,
      fields: ['providerId'],
    });
    return row;
  }
}
