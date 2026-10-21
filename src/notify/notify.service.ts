import { Injectable, Logger } from '@nestjs/common';
import type { Role } from '@prisma/client';
import { normalizePhone } from '../crypto/blind-index';
import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailTransport, SmsTransport } from './notify.provider';
import { TEMPLATES, type TemplateKind } from './templates';

/** Kinds that also go out by SMS when the patient has a phone number on file. */
const SMS_KINDS = new Set<TemplateKind>(['appointmentReminder']);

@Injectable()
export class NotifyService {
  private readonly logger = new Logger(NotifyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly email: EmailTransport,
    private readonly sms: SmsTransport,
  ) {}

  /** Sends to an address directly (account flows before a user exists). */
  async toEmail(address: string, kind: TemplateKind, link?: string) {
    const t = TEMPLATES[kind];
    await this.safely(kind, () =>
      this.email.deliver({
        channel: 'EMAIL',
        to: address,
        kind,
        subject: t.subject,
        body: t.body,
        link,
      }),
    );
  }

  async toUser(userId: string, kind: TemplateKind, link?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { patient: true },
    });
    if (!user || user.deletedAt || user.deactivatedAt) return;
    const address = await this.crypto.decrypt('User', 'email', user.id, user.emailEnc);
    await this.toEmail(address, kind, link);
    if (SMS_KINDS.has(kind) && user.patient?.phoneEnc) {
      const phone = await this.crypto.decrypt(
        'Patient',
        'phone',
        user.patient.id,
        user.patient.phoneEnc,
      );
      const t = TEMPLATES[kind];
      await this.safely(kind, () =>
        this.sms.deliver({
          channel: 'SMS',
          to: `+${normalizePhone(phone)}`,
          kind,
          subject: t.subject,
          body: t.body,
        }),
      );
    }
  }

  /** A patient without a portal account gets nothing (front desk calls them instead). */
  async toPatient(patientId: string, kind: TemplateKind) {
    const patient = await this.prisma.patient.findUnique({
      where: { id: patientId },
      select: { userId: true },
    });
    if (patient?.userId) await this.toUser(patient.userId, kind);
  }

  async toRole(role: Role, kind: TemplateKind) {
    const users = await this.prisma.user.findMany({
      where: { role, deletedAt: null, deactivatedAt: null },
      select: { id: true },
    });
    for (const u of users) await this.toUser(u.id, kind);
  }

  /** A failed notification must never fail (or roll back) the clinical action behind it. */
  private async safely(kind: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (err) {
      this.logger.error(
        { kind, err: err instanceof Error ? err.message : String(err) },
        'Notification delivery failed',
      );
    }
  }
}
