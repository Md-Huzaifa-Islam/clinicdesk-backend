import { Injectable } from '@nestjs/common';
import type { Appointment, Prisma, Service, VisitMode } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { AccessService } from '../access/access.service';
import { AuditContext } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { CryptoService } from '../crypto/crypto.service';
import { NotifyService } from '../notify/notify.service';
import {
  isExclusionViolation,
  PrismaService,
  withTxRetry,
  type Tx,
} from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import {
  ERROR_CODES,
  type bookAppointmentSchema,
  type Policies,
  type waitlistCreateSchema,
} from '../shared';
import { dayBounds, daysBetween, localDay, slotsForDay, type Busy } from './availability';

const ACTIVE: Prisma.EnumAppointmentStatusFilter = { in: ['BOOKED', 'CHECKED_IN'] };
/** "Join visit" opens this long before the start. */
export const JOIN_OPENS_MINUTES = 10;
export const JOIN_CLOSES_AFTER_END_MINUTES = 60;

type AppointmentWithRefs = Appointment & {
  provider: { id: string; displayName: string; specialty: string; color: string };
  service: { id: string; name: string; durationMin: number };
  patient?: { id: string; firstName: string; lastName: string };
};

@Injectable()
export class SchedulingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly access: AccessService,
    private readonly settings: SettingsService,
    private readonly notify: NotifyService,
  ) {}

  // ---------- catalog ----------

  async services() {
    const rows = await this.prisma.service.findMany({
      where: { active: true },
      orderBy: { name: 'asc' },
      include: {
        providers: { where: { provider: { active: true } }, select: { providerId: true } },
      },
    });
    return rows.map(({ providers, ...s }) => ({
      ...s,
      providerIds: providers.map((p) => p.providerId),
    }));
  }

  async providers() {
    const rows = await this.prisma.provider.findMany({
      where: { active: true, user: { deactivatedAt: null } },
      orderBy: { displayName: 'asc' },
      include: { services: { select: { serviceId: true } } },
    });
    return rows.map(({ services, userId: _u, ...p }) => ({
      ...p,
      serviceIds: services.map((s) => s.serviceId),
    }));
  }

  // ---------- availability ----------

  private async service(
    serviceId: string,
  ): Promise<Service & { providers: { providerId: string }[] }> {
    const s = await this.prisma.service.findUnique({
      where: { id: serviceId },
      include: {
        providers: { where: { provider: { active: true } }, select: { providerId: true } },
      },
    });
    if (!s || !s.active) throw AppException.notFound('Service');
    return s;
  }

  private window(actor: AuthUser | null, policies: Policies, now = new Date()) {
    const staff = actor && actor.role !== 'PATIENT';
    return {
      earliest: staff ? now : new Date(now.getTime() + policies.minBookingNoticeHours * 3_600_000),
      latest: new Date(now.getTime() + (staff ? 365 : policies.maxBookingDays) * 86_400_000),
    };
  }

  private async busy(
    providerIds: string[],
    start: Date,
    end: Date,
    excludeId?: string,
  ): Promise<Map<string, Busy[]>> {
    const rows = await this.prisma.appointment.findMany({
      where: {
        providerId: { in: providerIds },
        status: ACTIVE,
        startsAt: { lt: end },
        blockedUntil: { gt: start },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { providerId: true, startsAt: true, blockedUntil: true },
    });
    const map = new Map<string, Busy[]>(providerIds.map((id) => [id, []]));
    for (const r of rows) map.get(r.providerId)!.push({ start: r.startsAt, end: r.blockedUntil });
    return map;
  }

  /** Free slots per provider. Slots reveal no patient data, only "free". */
  async availability(
    actor: AuthUser | null,
    q: { serviceId: string; providerId?: string; from: string; to: string },
    excludeAppointmentId?: string,
  ) {
    const policies = await this.settings.policies();
    const service = await this.service(q.serviceId);
    const offered = service.providers.map((p) => p.providerId);
    const providerIds = q.providerId ? offered.filter((id) => id === q.providerId) : offered;
    const days = daysBetween(q.from, q.to, policies.timezone, 31);
    if (providerIds.length === 0 || days.length === 0)
      return { timezone: policies.timezone, days: [] };

    const hours = await this.prisma.providerHours.findMany({
      where: { providerId: { in: providerIds } },
    });
    const range = {
      start: dayBounds(days[0], policies.timezone).start,
      end: dayBounds(days[days.length - 1], policies.timezone).end,
    };
    const busy = await this.busy(providerIds, range.start, range.end, excludeAppointmentId);
    const { earliest, latest } = this.window(actor, policies);
    const rules = {
      durationMin: service.durationMin,
      bufferMin: service.bufferMin,
      timezone: policies.timezone,
      earliest,
      latest,
    };

    return {
      timezone: policies.timezone,
      days: days.map((date) => {
        const byStart = new Map<string, string[]>();
        for (const providerId of providerIds) {
          const own = hours.filter((h) => h.providerId === providerId);
          for (const slot of slotsForDay(date, own, busy.get(providerId)!, rules)) {
            const key = slot.toISOString();
            byStart.set(key, [...(byStart.get(key) ?? []), providerId]);
          }
        }
        const slots = [...byStart.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([startsAt, ids]) => ({ startsAt, providerIds: ids }));
        return { date, slots };
      }),
    };
  }

  /** Is `startsAt` a bookable slot for this provider right now? */
  private async isFreeSlot(
    actor: AuthUser,
    service: Service,
    providerId: string,
    startsAt: Date,
    excludeId?: string,
  ) {
    const policies = await this.settings.policies();
    const date = localDay(startsAt, policies.timezone);
    const hours = await this.prisma.providerHours.findMany({ where: { providerId } });
    const bounds = dayBounds(date, policies.timezone);
    const busy = (await this.busy([providerId], bounds.start, bounds.end, excludeId)).get(
      providerId,
    )!;
    const { earliest, latest } = this.window(actor, policies);
    const slots = slotsForDay(date, hours, busy, {
      durationMin: service.durationMin,
      bufferMin: service.bufferMin,
      timezone: policies.timezone,
      earliest,
      latest,
    });
    return slots.some((s) => s.getTime() === startsAt.getTime());
  }

  // ---------- booking ----------

  private resolvePatient(actor: AuthUser, patientId?: string): string {
    if (actor.role === 'PATIENT') {
      if (patientId && patientId !== actor.patientId)
        throw AppException.forbidden('Patients can only book for themselves');
      return actor.patientId!;
    }
    if (!patientId) throw AppException.badRequest('patientId is required when staff book');
    return patientId;
  }

  private assertMode(service: Service, mode: VisitMode) {
    if (service.mode !== 'BOTH' && service.mode !== mode) {
      throw AppException.badRequest(
        `${service.name} is ${service.mode === 'TELEHEALTH' ? 'telehealth only' : 'in person only'}`,
      );
    }
  }

  /** Providers to try for "first available": fewest bookings that day first, then by name. */
  private async candidates(
    actor: AuthUser,
    service: Service & { providers: { providerId: string }[] },
    requested: string,
    startsAt: Date,
  ) {
    const offered = service.providers.map((p) => p.providerId);
    if (actor.role === 'PROVIDER') {
      // Providers book only on their own schedule.
      if (requested !== actor.providerId)
        throw AppException.forbidden('Providers can only book on their own schedule');
    }
    if (requested !== 'any') {
      if (!offered.includes(requested))
        throw AppException.badRequest('That provider does not offer this service');
      return [requested];
    }
    const policies = await this.settings.policies();
    const bounds = dayBounds(localDay(startsAt, policies.timezone), policies.timezone);
    const counts = await this.prisma.appointment.groupBy({
      by: ['providerId'],
      where: {
        providerId: { in: offered },
        status: ACTIVE,
        startsAt: { gte: bounds.start, lt: bounds.end },
      },
      _count: true,
    });
    const providers = await this.prisma.provider.findMany({
      where: { id: { in: offered }, active: true },
      select: { id: true, displayName: true },
    });
    const load = new Map(counts.map((c) => [c.providerId, c._count]));
    return providers
      .sort(
        (a, b) =>
          (load.get(a.id) ?? 0) - (load.get(b.id) ?? 0) ||
          a.displayName.localeCompare(b.displayName),
      )
      .map((p) => p.id);
  }

  /** A booking transaction: retried on deadlock, with room to wait for another booking's lock. */
  private bookingTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTxRetry(() => this.prisma.$transaction(fn, { maxWait: 10_000, timeout: 20_000 }));
  }

  private async insert(
    tx: Tx,
    data: Omit<Prisma.AppointmentUncheckedCreateInput, 'id' | 'endsAt' | 'blockedUntil'>,
    service: Service,
    id = randomUUID(),
  ) {
    const startsAt = new Date(data.startsAt);
    const endsAt = new Date(startsAt.getTime() + service.durationMin * 60_000);
    // Serialise bookings per provider, then per patient (always in that order). Concurrent
    // inserts into an exclusion constraint otherwise deadlock; with the locks, the second
    // booking waits for the first to commit and gets a clean conflict.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'provider:' + data.providerId}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'patient:' + data.patientId}))`;
    return tx.appointment.create({
      data: {
        ...data,
        id,
        startsAt,
        endsAt,
        blockedUntil: new Date(endsAt.getTime() + service.bufferMin * 60_000),
      },
    });
  }

  async book(actor: AuthUser, input: z.infer<typeof bookAppointmentSchema>) {
    const patientId = this.resolvePatient(actor, input.patientId);
    await this.access.assertOnly(actor, patientId, 'appointments.write', {
      resource: 'Appointment',
      fields: ['schedule'],
    });
    const service = await this.service(input.serviceId);
    this.assertMode(service, input.mode);
    const startsAt = new Date(input.startsAt);
    const candidates = await this.candidates(actor, service, input.providerId, startsAt);

    for (const providerId of candidates) {
      if (!(await this.isFreeSlot(actor, service, providerId, startsAt))) continue;
      const id = randomUUID();
      try {
        const created = await this.bookingTx((tx) =>
          this.insert(
            tx,
            {
              patientId,
              providerId,
              serviceId: service.id,
              startsAt,
              mode: input.mode,
              reasonEnc: this.crypto.encryptOptional('Appointment', 'reason', id, input.reason),
              createdById: actor.id,
            },
            service,
            id,
          ),
        );
        AuditContext.touch(patientId, {
          resourceId: created.id,
          fields: ['schedule', ...(input.reason ? ['reason'] : [])],
        });
        await this.notify.toPatient(patientId, 'appointmentBooked');
        return this.view(await this.loadAppointment(created.id), { reason: input.reason ?? null });
      } catch (err) {
        // Lost the race for this slot (or the patient is double-booked): try the next provider.
        if (!isExclusionViolation(err)) throw err;
      }
    }
    throw AppException.conflict(
      'That time is no longer available. Pick another slot.',
      undefined,
      ERROR_CODES.SLOT_TAKEN,
    );
  }

  private async loadAppointment(id: string): Promise<AppointmentWithRefs> {
    const a = await this.prisma.appointment.findUnique({
      where: { id },
      include: {
        provider: { select: { id: true, displayName: true, specialty: true, color: true } },
        service: { select: { id: true, name: true, durationMin: true } },
        patient: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    if (!a) throw AppException.notFound('Appointment');
    return a;
  }

  /** Loads an appointment and checks the actor may act on its patient. */
  private async authorize(
    actor: AuthUser,
    id: string,
    capability: 'appointments.read' | 'appointments.write' | 'appointments.checkin',
    fields: string[],
  ) {
    const a = await this.loadAppointment(id);
    await this.access.assertOnly(actor, a.patientId, capability, {
      resource: 'Appointment',
      resourceId: id,
      fields,
    });
    if (
      actor.role === 'PROVIDER' &&
      capability !== 'appointments.read' &&
      a.providerId !== actor.providerId
    ) {
      AuditContext.deny(a.patientId, {
        resource: 'Appointment',
        resourceId: id,
        reason: 'not on own schedule',
      });
      throw AppException.forbidden('Providers can only change appointments on their own schedule');
    }
    return a;
  }

  async cancel(actor: AuthUser, id: string) {
    const a = await this.authorize(actor, id, 'appointments.write', ['status']);
    if (!['BOOKED', 'CHECKED_IN'].includes(a.status))
      throw AppException.conflict('This appointment can no longer be cancelled');
    if (actor.role === 'PATIENT') await this.assertCancellationWindow(a);
    await this.prisma.appointment.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    AuditContext.touch(a.patientId, { resourceId: id, fields: ['status'] });
    await this.slotOpened(a);
    if (actor.role !== 'PATIENT') await this.notify.toPatient(a.patientId, 'appointmentChanged');
    return this.view(await this.loadAppointment(id));
  }

  private async assertCancellationWindow(a: Appointment) {
    const { cancellationWindowHours } = await this.settings.policies();
    if (a.startsAt.getTime() - Date.now() < cancellationWindowHours * 3_600_000) {
      throw AppException.policy(
        `Appointments can be changed online up to ${cancellationWindowHours} hours before the start. Please call the clinic.`,
        { cancellationWindowHours },
      );
    }
  }

  /** Cancel + book in one transaction; the new row points back at the old one. */
  async reschedule(actor: AuthUser, id: string, startsAtISO: string, providerChoice?: string) {
    const a = await this.authorize(actor, id, 'appointments.write', ['schedule']);
    if (a.status !== 'BOOKED')
      throw AppException.conflict('Only booked appointments can be rescheduled');
    if (actor.role === 'PATIENT') await this.assertCancellationWindow(a);
    const service = await this.service(a.serviceId);
    const startsAt = new Date(startsAtISO);
    const candidates = await this.candidates(
      actor,
      service,
      providerChoice ?? a.providerId,
      startsAt,
    );

    for (const providerId of candidates) {
      if (!(await this.isFreeSlot(actor, service, providerId, startsAt, a.id))) continue;
      try {
        const created = await this.bookingTx(async (tx) => {
          await tx.appointment.update({
            where: { id: a.id },
            data: { status: 'CANCELLED', cancelledAt: new Date() },
          });
          const newId = randomUUID();
          const reason = await this.crypto.decryptOptional(
            'Appointment',
            'reason',
            a.id,
            a.reasonEnc,
          );
          return this.insert(
            tx,
            {
              patientId: a.patientId,
              providerId,
              serviceId: a.serviceId,
              startsAt,
              mode: a.mode,
              reasonEnc: this.crypto.encryptOptional('Appointment', 'reason', newId, reason),
              rescheduledFromId: a.id,
              createdById: actor.id,
            },
            service,
            newId,
          );
        });
        AuditContext.touch(a.patientId, { resourceId: created.id, fields: ['schedule'] });
        await this.slotOpened(a);
        await this.notify.toPatient(a.patientId, 'appointmentChanged');
        return this.view(await this.loadAppointment(created.id));
      } catch (err) {
        if (!isExclusionViolation(err)) throw err;
      }
    }
    throw AppException.conflict(
      'That time is no longer available. Pick another slot.',
      undefined,
      ERROR_CODES.SLOT_TAKEN,
    );
  }

  async checkIn(actor: AuthUser, id: string) {
    const a = await this.authorize(actor, id, 'appointments.checkin', ['status']);
    if (a.status !== 'BOOKED')
      throw AppException.conflict('Only booked appointments can be checked in');
    const { timezone } = await this.settings.policies();
    if (localDay(a.startsAt, timezone) !== localDay(new Date(), timezone))
      throw AppException.policy('Check-in is only possible on the day of the visit');
    await this.prisma.appointment.update({
      where: { id },
      data: { status: 'CHECKED_IN', checkedInAt: new Date() },
    });
    AuditContext.touch(a.patientId, { resourceId: id, fields: ['status'] });
    return this.view(await this.loadAppointment(id));
  }

  async noShow(actor: AuthUser, id: string) {
    const a = await this.authorize(actor, id, 'appointments.checkin', ['status']);
    if (!['BOOKED', 'CHECKED_IN'].includes(a.status))
      throw AppException.conflict('This appointment is already closed');
    if (a.startsAt > new Date())
      throw AppException.policy('A visit can only be marked as a no-show after its start time');
    await this.prisma.appointment.update({ where: { id }, data: { status: 'NO_SHOW' } });
    AuditContext.touch(a.patientId, { resourceId: id, fields: ['status'] });
    return this.view(await this.loadAppointment(id));
  }

  async complete(actor: AuthUser, id: string) {
    const a = await this.authorize(actor, id, 'appointments.checkin', ['status']);
    if (!['BOOKED', 'CHECKED_IN'].includes(a.status))
      throw AppException.conflict('This appointment is already closed');
    await this.prisma.appointment.update({ where: { id }, data: { status: 'COMPLETED' } });
    AuditContext.touch(a.patientId, { resourceId: id, fields: ['status'] });
    return this.view(await this.loadAppointment(id));
  }

  /** Front desk: the patient is here now; ignores working hours but not other bookings. */
  async walkIn(
    actor: AuthUser,
    input: { patientId: string; serviceId: string; providerId: string; reason?: string },
  ) {
    if (actor.role === 'PATIENT' || actor.role === 'PROVIDER')
      throw AppException.forbidden('Walk-ins are booked by the front desk');
    await this.access.assertOnly(actor, input.patientId, 'appointments.write', {
      resource: 'Appointment',
      fields: ['schedule'],
    });
    const service = await this.service(input.serviceId);
    if (!service.providers.some((p) => p.providerId === input.providerId))
      throw AppException.badRequest('That provider does not offer this service');
    const startsAt = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    const id = randomUUID();
    try {
      const created = await this.bookingTx((tx) =>
        this.insert(
          tx,
          {
            patientId: input.patientId,
            providerId: input.providerId,
            serviceId: service.id,
            startsAt,
            mode: 'IN_PERSON',
            status: 'CHECKED_IN',
            checkedInAt: startsAt,
            walkIn: true,
            reasonEnc: this.crypto.encryptOptional('Appointment', 'reason', id, input.reason),
            createdById: actor.id,
          },
          service,
          id,
        ),
      );
      AuditContext.touch(input.patientId, { resourceId: created.id, fields: ['schedule'] });
      return this.view(await this.loadAppointment(created.id));
    } catch (err) {
      if (isExclusionViolation(err))
        throw AppException.conflict(
          'That provider is with another patient right now',
          undefined,
          ERROR_CODES.SLOT_TAKEN,
        );
      throw err;
    }
  }

  // ---------- reading ----------

  async get(actor: AuthUser, id: string) {
    const a = await this.authorize(actor, id, 'appointments.read', ['schedule', 'reason']);
    AuditContext.touch(a.patientId, { resourceId: id, fields: ['schedule', 'reason'] });
    const reason = await this.crypto.decryptOptional('Appointment', 'reason', a.id, a.reasonEnc);
    return this.view(a, { reason, intake: (await this.intakeStatus([a]))[a.id] });
  }

  async mine(actor: AuthUser) {
    const rows = await this.prisma.appointment.findMany({
      where: { patientId: actor.patientId! },
      orderBy: { startsAt: 'desc' },
      take: 200,
      include: {
        provider: { select: { id: true, displayName: true, specialty: true, color: true } },
        service: { select: { id: true, name: true, durationMin: true } },
      },
    });
    AuditContext.touch(actor.patientId!, { fields: ['schedule'] });
    const intake = await this.intakeStatus(rows);
    const policies = await this.settings.policies();
    return Promise.all(
      rows.map(async (a) => ({
        ...this.view(a, {
          reason: await this.crypto.decryptOptional('Appointment', 'reason', a.id, a.reasonEnc),
          intake: intake[a.id],
        }),
        canChange:
          a.status === 'BOOKED' &&
          a.startsAt.getTime() - Date.now() >= policies.cancellationWindowHours * 3_600_000,
      })),
    );
  }

  /** Staff calendar. Providers see their own schedule; front desk and admin everyone's. */
  async calendar(actor: AuthUser, q: { from: string; to: string; providerId?: string }) {
    const from = new Date(q.from);
    const to = new Date(q.to);
    if (to.getTime() - from.getTime() > 42 * 86_400_000)
      throw AppException.badRequest('Ask for at most six weeks at a time');
    const where: Prisma.AppointmentWhereInput = {
      startsAt: { gte: from, lt: to },
      status: { not: 'CANCELLED' },
    };
    if (actor.role === 'PROVIDER') where.providerId = actor.providerId;
    else if (actor.role === 'PATIENT') where.patientId = actor.patientId;
    else if (q.providerId) where.providerId = q.providerId;
    const rows = await this.prisma.appointment.findMany({
      where,
      orderBy: { startsAt: 'asc' },
      take: 2000,
      include: {
        provider: { select: { id: true, displayName: true, specialty: true, color: true } },
        service: { select: { id: true, name: true, durationMin: true } },
        patient: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    AuditContext.touchMany(
      rows.map((r) => r.patientId),
      { fields: ['name', 'schedule'] },
    );
    const intake = await this.intakeStatus(rows);
    return rows.map((a) => this.view(a, { intake: intake[a.id] }));
  }

  async forPatient(actor: AuthUser, patientId: string) {
    await this.access.assert(actor, patientId, 'appointments.read', {
      resource: 'Appointment',
      fields: ['schedule'],
    });
    const rows = await this.prisma.appointment.findMany({
      where: { patientId },
      orderBy: { startsAt: 'desc' },
      take: 200,
      include: {
        provider: { select: { id: true, displayName: true, specialty: true, color: true } },
        service: { select: { id: true, name: true, durationMin: true } },
      },
    });
    const intake = await this.intakeStatus(rows);
    return rows.map((a) => this.view(a, { intake: intake[a.id] }));
  }

  /** Required forms for each appointment (active templates for its mode) vs completed. */
  async intakeStatus(
    appointments: Pick<Appointment, 'id' | 'mode'>[],
  ): Promise<Record<string, { required: number; completed: number }>> {
    if (appointments.length === 0) return {};
    const templates = await this.prisma.intakeFormTemplate.findMany({
      where: { active: true },
      select: { key: true, appliesTo: true },
    });
    const latest = new Map<string, string>();
    for (const t of templates) latest.set(t.key, t.appliesTo);
    const subs = await this.prisma.intakeSubmission.findMany({
      where: { appointmentId: { in: appointments.map((a) => a.id) } },
      select: { appointmentId: true, templateKey: true },
    });
    const out: Record<string, { required: number; completed: number }> = {};
    for (const a of appointments) {
      const keys = [...latest.entries()]
        .filter(([, applies]) => applies === 'ALL' || applies === a.mode)
        .map(([k]) => k);
      const done = new Set(subs.filter((s) => s.appointmentId === a.id).map((s) => s.templateKey));
      out[a.id] = { required: keys.length, completed: keys.filter((k) => done.has(k)).length };
    }
    return out;
  }

  view(
    a: AppointmentWithRefs | (Appointment & Pick<AppointmentWithRefs, 'provider' | 'service'>),
    extra: Record<string, unknown> = {},
  ) {
    const now = Date.now();
    const joinOpen =
      a.mode === 'TELEHEALTH' &&
      ['BOOKED', 'CHECKED_IN'].includes(a.status) &&
      now >= a.startsAt.getTime() - JOIN_OPENS_MINUTES * 60_000 &&
      now <= a.endsAt.getTime() + JOIN_CLOSES_AFTER_END_MINUTES * 60_000;
    const patient =
      'patient' in a && a.patient
        ? { id: a.patient.id, name: `${a.patient.firstName} ${a.patient.lastName}` }
        : undefined;
    return {
      id: a.id,
      patientId: a.patientId,
      ...(patient ? { patient } : {}),
      provider: a.provider,
      service: a.service,
      startsAt: a.startsAt,
      endsAt: a.endsAt,
      mode: a.mode,
      status: a.status,
      walkIn: a.walkIn,
      checkedInAt: a.checkedInAt,
      rescheduledFromId: a.rescheduledFromId,
      joinOpensAt:
        a.mode === 'TELEHEALTH'
          ? new Date(a.startsAt.getTime() - JOIN_OPENS_MINUTES * 60_000)
          : null,
      joinOpen,
      ...extra,
    };
  }

  // ---------- waitlist ----------

  /** A cancelled slot flags matching waitlist entries and tells the front desk. */
  private async slotOpened(a: Appointment) {
    if (a.startsAt < new Date()) return;
    const { count } = await this.prisma.waitlistEntry.updateMany({
      where: {
        serviceId: a.serviceId,
        resolvedAt: null,
        slotOpenAt: null,
        OR: [{ providerId: null }, { providerId: a.providerId }],
      },
      data: { slotOpenAt: a.startsAt },
    });
    if (count > 0) await this.notify.toRole('FRONT_DESK', 'waitlistSlotOpen');
  }

  async waitlist(actor: AuthUser) {
    if (actor.role === 'PATIENT') throw AppException.forbidden();
    const where: Prisma.WaitlistEntryWhereInput = { resolvedAt: null };
    if (actor.role === 'PROVIDER')
      where.OR = [{ providerId: actor.providerId }, { providerId: null }];
    const rows = await this.prisma.waitlistEntry.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
        service: { select: { id: true, name: true } },
      },
    });
    const visible =
      actor.role === 'PROVIDER' ? new Set(await this.access.carePatientIds(actor)) : null;
    const allowed = visible ? rows.filter((r) => visible.has(r.patientId)) : rows;
    AuditContext.touchMany(
      allowed.map((r) => r.patientId),
      { fields: ['name', 'note'] },
    );
    return Promise.all(
      allowed.map(async (r) => ({
        id: r.id,
        patient: { id: r.patient.id, name: `${r.patient.firstName} ${r.patient.lastName}` },
        service: r.service,
        providerId: r.providerId,
        note: await this.crypto.decryptOptional('WaitlistEntry', 'note', r.id, r.noteEnc),
        slotOpenAt: r.slotOpenAt,
        createdAt: r.createdAt,
      })),
    );
  }

  async addToWaitlist(actor: AuthUser, input: z.infer<typeof waitlistCreateSchema>) {
    if (actor.role === 'PATIENT') throw AppException.forbidden();
    await this.access.assert(actor, input.patientId, 'appointments.write', {
      resource: 'WaitlistEntry',
      fields: ['note'],
    });
    await this.service(input.serviceId);
    const id = randomUUID();
    const row = await this.prisma.waitlistEntry.create({
      data: {
        id,
        patientId: input.patientId,
        serviceId: input.serviceId,
        providerId: input.providerId ?? null,
        noteEnc: this.crypto.encryptOptional('WaitlistEntry', 'note', id, input.note),
        createdById: actor.id,
      },
    });
    return { id: row.id };
  }

  async resolveWaitlist(actor: AuthUser, id: string) {
    const row = await this.prisma.waitlistEntry.findUnique({ where: { id } });
    if (!row) throw AppException.notFound('Waitlist entry');
    await this.access.assert(actor, row.patientId, 'appointments.write', {
      resource: 'WaitlistEntry',
      resourceId: id,
    });
    await this.prisma.waitlistEntry.update({ where: { id }, data: { resolvedAt: new Date() } });
    return { ok: true };
  }
}
