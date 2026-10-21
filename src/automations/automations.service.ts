import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DateTime } from 'luxon';
import { NotifyService } from '../notify/notify.service';
import type { TemplateKind } from '../notify/templates';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';

export interface AutomationReport {
  reminders: number;
  intakeReminders: number;
  noShowFollowUps: number;
  recallNotices: number;
}

const HOUR = 3_600_000;

/**
 * Time-based jobs (spec §4.3). Every send claims a unique `reminder_log` key first, so a job
 * that runs twice (two workers, a retry, an overlapping tick) sends each message once.
 */
@Injectable()
export class AutomationsService {
  private readonly logger = new Logger(AutomationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly notify: NotifyService,
  ) {}

  async run(now = new Date()): Promise<AutomationReport> {
    const policies = await this.settings.policies();
    return {
      reminders: await this.reminders(now, policies.reminderHoursBefore),
      intakeReminders: await this.intakeReminders(now, policies.intakeReminderHoursBefore),
      noShowFollowUps: await this.noShowFollowUps(now),
      recallNotices: await this.recallNotices(now, policies.timezone),
    };
  }

  async runLogged(now = new Date()) {
    const report = await this.run(now);
    const sent = Object.values(report).reduce((a, b) => a + b, 0);
    if (sent > 0) this.logger.log({ report }, 'Automations sent notifications');
    return report;
  }

  /** True only for the first caller with this key. */
  private async claim(key: string, at: Date): Promise<boolean> {
    try {
      await this.prisma.reminderLog.create({ data: { key, sentAt: at } });
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return false;
      throw err;
    }
  }

  private async send(key: string, at: Date, patientId: string, kind: TemplateKind) {
    if (!(await this.claim(key, at))) return 0;
    await this.notify.toPatient(patientId, kind);
    return 1;
  }

  /**
   * "48 h before" and "2 h before" (configurable). A reminder only goes out if the visit was
   * booked before that point: booking 30 h ahead gets the 2 h reminder, not a late 48 h one.
   */
  private async reminders(now: Date, hoursBefore: number[]) {
    let sent = 0;
    for (const h of hoursBefore) {
      const due = await this.prisma.appointment.findMany({
        where: {
          status: { in: ['BOOKED', 'CHECKED_IN'] },
          startsAt: { gt: now, lte: new Date(now.getTime() + h * HOUR) },
        },
        select: { id: true, patientId: true, startsAt: true, createdAt: true },
      });
      for (const a of due) {
        if (a.startsAt.getTime() - a.createdAt.getTime() <= h * HOUR) continue;
        sent += await this.send(`appt:${a.id}:${h}h`, now, a.patientId, 'appointmentReminder');
      }
    }
    return sent;
  }

  private async intakeReminders(now: Date, hoursBefore: number) {
    const upcoming = await this.prisma.appointment.findMany({
      where: {
        status: 'BOOKED',
        startsAt: { gt: now, lte: new Date(now.getTime() + hoursBefore * HOUR) },
      },
      select: { id: true, patientId: true, mode: true, intakes: { select: { templateKey: true } } },
    });
    if (upcoming.length === 0) return 0;
    const templates = await this.prisma.intakeFormTemplate.findMany({
      where: { active: true },
      select: { key: true, appliesTo: true },
    });
    let sent = 0;
    for (const a of upcoming) {
      const required = templates
        .filter((t) => t.appliesTo === 'ALL' || t.appliesTo === a.mode)
        .map((t) => t.key);
      const done = new Set(a.intakes.map((i) => i.templateKey));
      if (required.every((k) => done.has(k))) continue;
      sent += await this.send(`appt:${a.id}:intake`, now, a.patientId, 'intakeReminder');
    }
    return sent;
  }

  private async noShowFollowUps(now: Date) {
    const missed = await this.prisma.appointment.findMany({
      where: {
        status: 'NO_SHOW',
        startsAt: { gte: new Date(now.getTime() - 7 * 24 * HOUR), lte: now },
      },
      select: { id: true, patientId: true },
    });
    let sent = 0;
    for (const a of missed)
      sent += await this.send(`appt:${a.id}:noshow`, now, a.patientId, 'noShowFollowUp');
    return sent;
  }

  private async recallNotices(now: Date, timezone: string) {
    const today = DateTime.fromJSDate(now, { zone: timezone }).toISODate()!;
    const due = await this.prisma.recallTask.findMany({
      where: { done: false, dueDate: { lte: new Date(`${today}T00:00:00Z`) } },
      select: { id: true, patientId: true },
    });
    let sent = 0;
    for (const r of due)
      sent += await this.send(`recall:${r.id}:due`, now, r.patientId, 'recallDue');
    return sent;
  }
}
