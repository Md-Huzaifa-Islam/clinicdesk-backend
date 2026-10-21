import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { DateTime } from 'luxon';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { AuditService, actorFields } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { hashToken, randomToken } from '../common/tokens';
import { ENV, type Env } from '../config/env';
import { CryptoService } from '../crypto/crypto.service';
import { NotifyService } from '../notify/notify.service';
import { PrismaService } from '../prisma/prisma.service';
import { daysBetween, localDay } from '../scheduling/availability';
import { SchedulingService } from '../scheduling/scheduling.service';
import { SettingsService } from '../settings/settings.service';
import type {
  providerHoursSchema,
  serviceUpsertSchema,
  staffInviteSchema,
  staffUpdateSchema,
} from '../shared';

const INVITE_TTL_MS = 72 * 3_600_000;

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly notify: NotifyService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly scheduling: SchedulingService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // ---------- staff ----------

  async staff() {
    const users = await this.prisma.user.findMany({
      where: { role: { not: 'PATIENT' } },
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
      include: { provider: true },
    });
    const invites = await this.prisma.staffInvite.findMany({
      where: { acceptedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    return {
      staff: await Promise.all(
        users.map(async (u) => ({
          id: u.id,
          name: u.name,
          email: await this.crypto.decrypt('User', 'email', u.id, u.emailEnc),
          role: u.role,
          mfaEnabled: u.mfaEnabled,
          lastActiveAt: u.lastActiveAt,
          active: !u.deactivatedAt,
          lockedUntil: u.lockedUntil && u.lockedUntil > new Date() ? u.lockedUntil : null,
          provider: u.provider
            ? {
                id: u.provider.id,
                specialty: u.provider.specialty,
                color: u.provider.color,
                bio: u.provider.bio,
              }
            : null,
        })),
      ),
      invites: await Promise.all(
        invites.map(async (i) => ({
          id: i.id,
          name: i.name,
          role: i.role,
          email: await this.crypto.decrypt('StaffInvite', 'email', i.id, i.emailEnc),
          expiresAt: i.expiresAt,
        })),
      ),
    };
  }

  async invite(actor: AuthUser, input: z.infer<typeof staffInviteSchema>) {
    const emailIdx = this.crypto.blindIndex('email', input.email);
    if (await this.prisma.user.findUnique({ where: { emailBlindIdx: emailIdx } }))
      throw AppException.conflict('Someone already has an account with this email');
    const token = randomToken();
    const id = randomUUID();
    await this.prisma.staffInvite.create({
      data: {
        id,
        emailBlindIdx: emailIdx,
        emailEnc: this.crypto.encrypt('StaffInvite', 'email', id, input.email),
        name: input.name,
        role: input.role,
        specialty: input.specialty ?? null,
        tokenHash: hashToken(token),
        invitedById: actor.id,
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      },
    });
    await this.notify.toEmail(
      input.email,
      'staffInvite',
      `${this.env.APP_URL}/invite?token=${encodeURIComponent(token)}`,
    );
    await this.audit.append([
      {
        ...actorFields(actor),
        resource: 'StaffInvite',
        resourceId: id,
        action: 'CREATE',
        fields: ['role'],
        reason: `invited as ${input.role}`,
      },
    ]);
    return { id, expiresAt: new Date(Date.now() + INVITE_TTL_MS) };
  }

  async updateStaff(actor: AuthUser, userId: string, input: z.infer<typeof staffUpdateSchema>) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { provider: true },
    });
    if (!user || user.role === 'PATIENT') throw AppException.notFound('Staff member');
    if (userId === actor.id && (input.active === false || (input.role && input.role !== 'ADMIN'))) {
      throw AppException.badRequest("You can't deactivate or demote yourself");
    }
    const data: Prisma.UserUpdateInput = {};
    const changes: string[] = [];
    if (input.role && input.role !== user.role) {
      data.role = input.role;
      changes.push('role');
      if (input.role === 'PROVIDER' && !user.provider) {
        await this.prisma.provider.create({
          data: { id: randomUUID(), userId, displayName: user.name, specialty: 'Family Medicine' },
        });
      }
      if (user.provider)
        await this.prisma.provider.update({
          where: { id: user.provider.id },
          data: { active: input.role === 'PROVIDER' },
        });
    }
    if (input.active !== undefined) {
      data.deactivatedAt = input.active ? null : new Date();
      changes.push('active');
    }
    if (input.resetMfa) {
      data.mfaEnabled = false;
      data.mfaSecretEnc = null;
      data.mfaLastStep = null;
      changes.push('mfa');
    }
    await this.prisma.user.update({ where: { id: userId }, data });
    // Role changes, deactivation and MFA resets all end current sessions.
    if (changes.length)
      await this.auth.revokeAllSessions(userId, `admin changed ${changes.join(', ')}`);
    await this.audit.append([
      {
        ...actorFields(actor),
        resource: 'User',
        resourceId: userId,
        action: 'UPDATE',
        fields: changes,
      },
    ]);
    return { ok: true, changed: changes };
  }

  async updateProviderProfile(
    providerId: string,
    input: { bio?: string; specialty?: string; color?: string; displayName?: string },
  ) {
    const p = await this.prisma.provider.findUnique({ where: { id: providerId } });
    if (!p) throw AppException.notFound('Provider');
    return this.prisma.provider.update({ where: { id: providerId }, data: input });
  }

  // ---------- services & hours ----------

  async services() {
    const rows = await this.prisma.service.findMany({
      orderBy: { name: 'asc' },
      include: { providers: { select: { providerId: true } } },
    });
    return rows.map(({ providers, ...s }) => ({
      ...s,
      providerIds: providers.map((p) => p.providerId),
    }));
  }

  async upsertService(id: string | null, input: z.infer<typeof serviceUpsertSchema>) {
    const { providerIds, ...fields } = input;
    const serviceId = id ?? randomUUID();
    await this.prisma.$transaction(async (tx) => {
      if (id) {
        const existing = await tx.service.findUnique({ where: { id } });
        if (!existing) throw AppException.notFound('Service');
        await tx.service.update({ where: { id }, data: fields });
        await tx.providerService.deleteMany({ where: { serviceId: id } });
      } else {
        await tx.service.create({ data: { id: serviceId, ...fields } });
      }
      await tx.providerService.createMany({
        data: providerIds.map((providerId) => ({ providerId, serviceId })),
      });
    });
    return (await this.services()).find((s) => s.id === serviceId);
  }

  async hours(providerId: string) {
    return this.prisma.providerHours.findMany({
      where: { providerId },
      orderBy: { weekday: 'asc' },
    });
  }

  async setHours(providerId: string, input: z.infer<typeof providerHoursSchema>) {
    if (!(await this.prisma.provider.findUnique({ where: { id: providerId } })))
      throw AppException.notFound('Provider');
    await this.prisma.$transaction([
      this.prisma.providerHours.deleteMany({ where: { providerId } }),
      this.prisma.providerHours.createMany({
        data: input.days.map((d) => ({
          providerId,
          weekday: d.weekday,
          start: d.start,
          end: d.end,
          breakStart: d.breakStart ?? null,
          breakEnd: d.breakEnd ?? null,
        })),
      }),
    ]);
    return this.hours(providerId);
  }

  // ---------- analytics (aggregates only, no PHI) ----------

  async analytics(days: number) {
    const { timezone } = await this.settings.policies();
    // Whole local days: [start of (today - days), start of today).
    const today = DateTime.now().setZone(timezone).startOf('day');
    const from = today.minus({ days }).toJSDate();
    const now = today.toJSDate();

    const perDay = await this.prisma.$queryRaw<{ day: Date; mode: string; n: number }[]>`
      SELECT date_trunc('day', starts_at AT TIME ZONE ${timezone}) AS day, mode::text AS mode, count(*)::int AS n
      FROM appointments WHERE starts_at >= ${from} AND starts_at < ${now} AND status <> 'CANCELLED'
      GROUP BY 1, 2 ORDER BY 1`;
    const byDay = new Map<string, { date: string; inPerson: number; telehealth: number }>();
    for (const r of perDay) {
      const date = r.day.toISOString().slice(0, 10);
      const row = byDay.get(date) ?? { date, inPerson: 0, telehealth: 0 };
      if (r.mode === 'TELEHEALTH') row.telehealth += r.n;
      else row.inPerson += r.n;
      byDay.set(date, row);
    }

    const outcomes = await this.prisma.appointment.groupBy({
      by: ['status'],
      where: {
        startsAt: { gte: from, lt: now },
        status: { in: ['COMPLETED', 'NO_SHOW', 'CHECKED_IN'] },
      },
      _count: true,
    });
    const count = (s: string) => outcomes.find((o) => o.status === s)?._count ?? 0;
    const attendedOrMissed = count('COMPLETED') + count('CHECKED_IN') + count('NO_SHOW');

    const modes = await this.prisma.appointment.groupBy({
      by: ['mode'],
      where: { startsAt: { gte: from, lt: now }, status: { not: 'CANCELLED' } },
      _count: true,
    });

    // Utilisation = booked visit minutes / working minutes in the period, per provider.
    const providers = await this.prisma.provider.findMany({
      where: { active: true },
      include: { hours: true },
    });
    const periodDays = daysBetween(
      localDay(from, timezone),
      today.minus({ days: 1 }).toISODate()!,
      timezone,
      400,
    );
    const booked = await this.prisma.$queryRaw<{ provider_id: string; minutes: number }[]>`
      SELECT provider_id, coalesce(sum(extract(epoch FROM ends_at - starts_at) / 60), 0)::int AS minutes
      FROM appointments WHERE starts_at >= ${from} AND starts_at < ${now} AND status <> 'CANCELLED'
      GROUP BY provider_id`;
    const utilization = providers.map((p) => {
      let available = 0;
      for (const day of periodDays) {
        const h = p.hours.find(
          (x) => x.weekday === DateTime.fromISO(day, { zone: timezone }).weekday,
        );
        if (!h) continue;
        const mins = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
        available +=
          mins(h.end) -
          mins(h.start) -
          (h.breakStart && h.breakEnd ? mins(h.breakEnd) - mins(h.breakStart) : 0);
      }
      const used = booked.find((b) => b.provider_id === p.id)?.minutes ?? 0;
      return {
        providerId: p.id,
        name: p.displayName,
        bookedMinutes: used,
        availableMinutes: available,
        utilization: available ? Math.round((used / available) * 1000) / 10 : 0,
      };
    });

    // Intake completion: visits in the period (not cancelled) whose required forms were all done.
    const visits = await this.prisma.appointment.findMany({
      where: { startsAt: { gte: from, lt: now }, status: { not: 'CANCELLED' } },
      select: { id: true, mode: true },
    });
    const status = await this.scheduling.intakeStatus(visits);
    const needing = Object.values(status).filter((s) => s.required > 0);
    const complete = needing.filter((s) => s.completed >= s.required).length;

    // Response time: patient message → first care-team reply in the same thread.
    const response = await this.prisma.$queryRaw<{ avg_minutes: number | null; replies: number }[]>`
      SELECT avg(extract(epoch FROM r.created_at - p.created_at) / 60)::float AS avg_minutes, count(*)::int AS replies
      FROM message_items p
      JOIN LATERAL (
        SELECT created_at FROM message_items r
        WHERE r.thread_id = p.thread_id AND r.sender_role <> 'PATIENT' AND r.created_at > p.created_at
        ORDER BY created_at LIMIT 1
      ) r ON true
      WHERE p.sender_role = 'PATIENT' AND p.created_at >= ${from}
        AND NOT EXISTS (SELECT 1 FROM message_items q WHERE q.thread_id = p.thread_id AND q.sender_role = 'PATIENT' AND q.created_at > p.created_at AND q.created_at < r.created_at)`;

    return {
      days,
      timezone,
      appointmentsPerDay: [...byDay.values()],
      totals: {
        appointments: [...byDay.values()].reduce((a, d) => a + d.inPerson + d.telehealth, 0),
        noShows: count('NO_SHOW'),
        completed: count('COMPLETED'),
      },
      noShowRate: attendedOrMissed
        ? Math.round((count('NO_SHOW') / attendedOrMissed) * 1000) / 10
        : 0,
      modeSplit: {
        inPerson: modes.find((m) => m.mode === 'IN_PERSON')?._count ?? 0,
        telehealth: modes.find((m) => m.mode === 'TELEHEALTH')?._count ?? 0,
      },
      utilization,
      intakeCompletionRate: needing.length
        ? Math.round((complete / needing.length) * 1000) / 10
        : 0,
      messageResponse: {
        averageMinutes: response[0]?.avg_minutes ? Math.round(response[0].avg_minutes) : null,
        replies: response[0]?.replies ?? 0,
      },
    };
  }
}
