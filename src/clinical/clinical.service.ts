import { Injectable } from '@nestjs/common';
import type { Encounter } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import type { z } from 'zod';
import { AccessService } from '../access/access.service';
import { AuditContext } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { CryptoService } from '../crypto/crypto.service';
import { NotifyService } from '../notify/notify.service';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import type { recallCreateSchema, Soap } from '../shared';

const SOAP_FIELDS = ['subjective', 'objective', 'assessment', 'plan'];
const EMPTY_SOAP: Soap = { subjective: '', objective: '', assessment: '', plan: '' };

@Injectable()
export class ClinicalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly access: AccessService,
    private readonly notify: NotifyService,
    private readonly settings: SettingsService,
  ) {}

  private async soap(e: Encounter): Promise<Soap> {
    return (await this.crypto.decryptJson('Encounter', 'soap', e.id, e.soapEnc)) as Soap;
  }

  private async loadEncounter(id: string) {
    const e = await this.prisma.encounter.findUnique({
      where: { id },
      include: {
        provider: { select: { id: true, displayName: true } },
        appointment: {
          select: {
            id: true,
            startsAt: true,
            mode: true,
            status: true,
            service: { select: { name: true } },
          },
        },
      },
    });
    if (!e) throw AppException.notFound('Encounter');
    return e;
  }

  /** All versions of the note this encounter belongs to (v1 → amendments), oldest first. */
  private async versions(appointmentId: string) {
    return this.prisma.encounter.findMany({
      where: { appointmentId },
      orderBy: { version: 'asc' },
      select: {
        id: true,
        version: true,
        status: true,
        signedAt: true,
        amendReason: true,
        createdAt: true,
      },
    });
  }

  private assertAuthor(actor: AuthUser, e: Encounter) {
    if (actor.providerId !== e.providerId) {
      AuditContext.deny(e.patientId, {
        resource: 'Encounter',
        resourceId: e.id,
        reason: 'not the author',
      });
      throw AppException.forbidden('Only the author can change this note');
    }
  }

  async start(actor: AuthUser, appointmentId: string) {
    const appt = await this.prisma.appointment.findUnique({ where: { id: appointmentId } });
    if (!appt) throw AppException.notFound('Appointment');
    await this.access.assertOnly(actor, appt.patientId, 'clinical.write', {
      resource: 'Encounter',
      fields: SOAP_FIELDS,
    });
    if (appt.providerId !== actor.providerId)
      throw AppException.forbidden('You can only write notes for your own appointments');
    if (appt.status === 'CANCELLED') throw AppException.conflict('This appointment was cancelled');
    const existing = await this.prisma.encounter.findFirst({
      where: { appointmentId },
      orderBy: { version: 'desc' },
    });
    if (existing) {
      AuditContext.touch(appt.patientId, {
        resource: 'Encounter',
        resourceId: existing.id,
        action: 'READ',
        fields: SOAP_FIELDS,
      });
      return this.view(await this.loadEncounter(existing.id));
    }
    const id = randomUUID();
    await this.prisma.encounter.create({
      data: {
        id,
        appointmentId,
        providerId: actor.providerId!,
        patientId: appt.patientId,
        soapEnc: this.crypto.encryptJson('Encounter', 'soap', id, EMPTY_SOAP),
      },
    });
    AuditContext.touch(appt.patientId, {
      resource: 'Encounter',
      resourceId: id,
      fields: SOAP_FIELDS,
    });
    return this.view(await this.loadEncounter(id));
  }

  async get(actor: AuthUser, id: string) {
    const e = await this.loadEncounter(id);
    await this.access.assert(actor, e.patientId, 'clinical.read', {
      resource: 'Encounter',
      resourceId: id,
      fields: SOAP_FIELDS,
    });
    return this.view(e);
  }

  private async view(e: Awaited<ReturnType<ClinicalService['loadEncounter']>>) {
    const summary = await this.prisma.visitSummary.findFirst({
      where: { encounterId: e.id },
      orderBy: { createdAt: 'desc' },
    });
    const patient = await this.prisma.patient.findUniqueOrThrow({
      where: { id: e.patientId },
      select: { id: true, firstName: true, lastName: true },
    });
    return {
      id: e.id,
      patient: { id: patient.id, name: `${patient.firstName} ${patient.lastName}` },
      appointment: e.appointment,
      provider: e.provider,
      status: e.status,
      version: e.version,
      amendsId: e.amendsId,
      amendReason: e.amendReason,
      signedAt: e.signedAt,
      updatedAt: e.updatedAt,
      soap: await this.soap(e),
      versions: await this.versions(e.appointmentId),
      summary: summary
        ? {
            id: summary.id,
            content: await this.crypto.decrypt(
              'VisitSummary',
              'content',
              summary.id,
              summary.contentEnc,
            ),
            sharedAt: summary.sharedAt,
            readAt: summary.readAt,
          }
        : null,
    };
  }

  async saveDraft(actor: AuthUser, id: string, soap: Soap) {
    const e = await this.loadEncounter(id);
    await this.access.assertOnly(actor, e.patientId, 'clinical.write', {
      resource: 'Encounter',
      resourceId: id,
    });
    this.assertAuthor(actor, e);
    if (e.status === 'SIGNED')
      throw AppException.conflict('Signed notes are locked. Create an amendment instead.');
    await this.prisma.encounter.update({
      where: { id },
      data: { soapEnc: this.crypto.encryptJson('Encounter', 'soap', id, soap) },
    });
    AuditContext.touch(e.patientId, { resource: 'Encounter', resourceId: id, fields: SOAP_FIELDS });
    return this.view(await this.loadEncounter(id));
  }

  async sign(actor: AuthUser, id: string) {
    const e = await this.loadEncounter(id);
    await this.access.assertOnly(actor, e.patientId, 'clinical.write', {
      resource: 'Encounter',
      resourceId: id,
    });
    this.assertAuthor(actor, e);
    if (e.status === 'SIGNED') throw AppException.conflict('This note is already signed');
    const soap = await this.soap(e);
    if (!soap.assessment.trim() || !soap.plan.trim())
      throw AppException.badRequest(
        'A note needs at least an assessment and a plan before signing',
      );
    // Conditional on DRAFT: two concurrent sign requests can't both succeed.
    const { count } = await this.prisma.encounter.updateMany({
      where: { id, status: 'DRAFT' },
      data: { status: 'SIGNED', signedAt: new Date() },
    });
    if (count === 0) throw AppException.conflict('This note is already signed');
    AuditContext.touch(e.patientId, { resource: 'Encounter', resourceId: id, fields: ['status'] });
    return this.view(await this.loadEncounter(id));
  }

  /** A new DRAFT version prefilled from the signed one; the signed row stays untouched. */
  async amend(actor: AuthUser, id: string, reason: string) {
    const e = await this.loadEncounter(id);
    await this.access.assertOnly(actor, e.patientId, 'clinical.write', {
      resource: 'Encounter',
      resourceId: id,
    });
    this.assertAuthor(actor, e);
    if (e.status !== 'SIGNED')
      throw AppException.conflict('Only signed notes can be amended; edit the draft instead');
    const newer = await this.prisma.encounter.findUnique({ where: { amendsId: id } });
    if (newer)
      throw AppException.conflict('This version was already amended; amend the latest version', {
        latestId: newer.id,
      });
    const newId = randomUUID();
    await this.prisma.encounter.create({
      data: {
        id: newId,
        appointmentId: e.appointmentId,
        providerId: e.providerId,
        patientId: e.patientId,
        soapEnc: this.crypto.encryptJson('Encounter', 'soap', newId, await this.soap(e)),
        version: e.version + 1,
        amendsId: e.id,
        amendReason: reason,
      },
    });
    AuditContext.touch(e.patientId, {
      resource: 'Encounter',
      resourceId: newId,
      fields: SOAP_FIELDS,
      reason: null,
    });
    return this.view(await this.loadEncounter(newId));
  }

  async forPatient(actor: AuthUser, patientId: string) {
    await this.access.assert(actor, patientId, 'clinical.read', {
      resource: 'Encounter',
      fields: SOAP_FIELDS,
    });
    const rows = await this.prisma.encounter.findMany({
      where: { patientId, amendedBy: null },
      orderBy: { createdAt: 'desc' },
      include: {
        provider: { select: { id: true, displayName: true } },
        appointment: {
          select: { id: true, startsAt: true, mode: true, service: { select: { name: true } } },
        },
      },
    });
    return Promise.all(
      rows.map(async (e) => {
        const soap = await this.soap(e);
        return {
          id: e.id,
          status: e.status,
          version: e.version,
          signedAt: e.signedAt,
          provider: e.provider,
          appointment: e.appointment,
          assessment: soap.assessment,
          plan: soap.plan,
        };
      }),
    );
  }

  // ---------- visit summaries ----------

  async createSummary(
    actor: AuthUser,
    input: { encounterId: string; content: string; share: boolean },
  ) {
    const e = await this.loadEncounter(input.encounterId);
    await this.access.assertOnly(actor, e.patientId, 'clinical.write', {
      resource: 'VisitSummary',
    });
    this.assertAuthor(actor, e);
    if (e.status !== 'SIGNED')
      throw AppException.conflict('Sign the note before sharing a summary');
    const id = randomUUID();
    const summary = await this.prisma.visitSummary.create({
      data: {
        id,
        encounterId: e.id,
        patientId: e.patientId,
        contentEnc: this.crypto.encrypt('VisitSummary', 'content', id, input.content),
        createdById: actor.id,
        sharedAt: input.share ? new Date() : null,
      },
    });
    AuditContext.touch(e.patientId, {
      resource: 'VisitSummary',
      resourceId: id,
      fields: ['content'],
    });
    if (input.share) await this.notify.toPatient(e.patientId, 'visitSummaryShared');
    return { id: summary.id, sharedAt: summary.sharedAt };
  }

  async shareSummary(actor: AuthUser, id: string) {
    const s = await this.prisma.visitSummary.findUnique({
      where: { id },
      include: { encounter: true },
    });
    if (!s) throw AppException.notFound('Visit summary');
    await this.access.assertOnly(actor, s.patientId, 'clinical.write', {
      resource: 'VisitSummary',
      resourceId: id,
    });
    this.assertAuthor(actor, s.encounter);
    if (s.sharedAt) return { id, sharedAt: s.sharedAt };
    const updated = await this.prisma.visitSummary.update({
      where: { id },
      data: { sharedAt: new Date() },
    });
    AuditContext.touch(s.patientId, {
      resource: 'VisitSummary',
      resourceId: id,
      fields: ['sharedAt'],
    });
    await this.notify.toPatient(s.patientId, 'visitSummaryShared');
    return { id, sharedAt: updated.sharedAt };
  }

  private async summaryView(
    s: {
      id: string;
      contentEnc: string;
      sharedAt: Date | null;
      readAt: Date | null;
      createdAt: Date;
      encounter: {
        provider: { displayName: string };
        appointment: { startsAt: Date; service: { name: string } };
      };
    },
    withContent: boolean,
  ) {
    return {
      id: s.id,
      provider: s.encounter.provider.displayName,
      visitDate: s.encounter.appointment.startsAt,
      service: s.encounter.appointment.service.name,
      sharedAt: s.sharedAt,
      readAt: s.readAt,
      createdAt: s.createdAt,
      ...(withContent
        ? { content: await this.crypto.decrypt('VisitSummary', 'content', s.id, s.contentEnc) }
        : {}),
    };
  }

  private summaryInclude = {
    encounter: {
      select: {
        provider: { select: { displayName: true } },
        appointment: { select: { startsAt: true, service: { select: { name: true } } } },
      },
    },
  } as const;

  /** Patients only ever see summaries that were shared with them. */
  async mySummaries(actor: AuthUser) {
    const rows = await this.prisma.visitSummary.findMany({
      where: { patientId: actor.patientId!, sharedAt: { not: null } },
      orderBy: { sharedAt: 'desc' },
      include: this.summaryInclude,
    });
    AuditContext.touch(actor.patientId!, { resource: 'VisitSummary', fields: ['content'] });
    return Promise.all(rows.map((r) => this.summaryView(r, false)));
  }

  async mySummary(actor: AuthUser, id: string) {
    const s = await this.prisma.visitSummary.findUnique({
      where: { id },
      include: this.summaryInclude,
    });
    if (!s || s.patientId !== actor.patientId || !s.sharedAt) {
      AuditContext.deny(s?.patientId ?? null, {
        resource: 'VisitSummary',
        resourceId: id,
        reason: 'not shared with this patient',
      });
      throw AppException.forbidden();
    }
    if (!s.readAt)
      await this.prisma.visitSummary.update({ where: { id }, data: { readAt: new Date() } });
    AuditContext.touch(s.patientId, {
      resource: 'VisitSummary',
      resourceId: id,
      fields: ['content'],
    });
    return this.summaryView({ ...s, readAt: s.readAt ?? new Date() }, true);
  }

  async summariesForPatient(actor: AuthUser, patientId: string) {
    await this.access.assert(actor, patientId, 'summaries.read', {
      resource: 'VisitSummary',
      fields: ['content'],
    });
    const rows = await this.prisma.visitSummary.findMany({
      where: { patientId },
      orderBy: { createdAt: 'desc' },
      include: this.summaryInclude,
    });
    return Promise.all(rows.map((r) => this.summaryView(r, true)));
  }

  // ---------- recall tasks ----------

  async createRecall(actor: AuthUser, input: z.infer<typeof recallCreateSchema>) {
    if (actor.role !== 'PROVIDER')
      throw AppException.forbidden('Follow-ups are ordered by a provider');
    await this.access.assertOnly(actor, input.patientId, 'recalls.write', {
      resource: 'RecallTask',
      fields: ['note'],
    });
    const { timezone } = await this.settings.policies();
    const due =
      input.dueDate ??
      DateTime.now().setZone(timezone).plus({ months: input.dueInMonths! }).toISODate()!;
    const id = randomUUID();
    const row = await this.prisma.recallTask.create({
      data: {
        id,
        patientId: input.patientId,
        providerId: actor.providerId!,
        encounterId: input.encounterId ?? null,
        dueDate: new Date(`${due}T00:00:00Z`),
        noteEnc: this.crypto.encrypt('RecallTask', 'note', id, input.note),
      },
    });
    AuditContext.touch(input.patientId, {
      resource: 'RecallTask',
      resourceId: id,
      fields: ['note', 'dueDate'],
    });
    return { id: row.id, dueDate: due };
  }

  async recalls(actor: AuthUser, status: 'open' | 'done' = 'open') {
    const rows = await this.prisma.recallTask.findMany({
      where: {
        done: status === 'done',
        ...(actor.role === 'PROVIDER' ? { providerId: actor.providerId } : {}),
      },
      orderBy: { dueDate: status === 'done' ? 'desc' : 'asc' },
      take: 300,
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
        provider: { select: { id: true, displayName: true } },
      },
    });
    AuditContext.touchMany(
      rows.map((r) => r.patientId),
      { resource: 'RecallTask', fields: ['note', 'dueDate'] },
    );
    const today = new Date().toISOString().slice(0, 10);
    return Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        patient: { id: r.patient.id, name: `${r.patient.firstName} ${r.patient.lastName}` },
        provider: r.provider,
        dueDate: r.dueDate.toISOString().slice(0, 10),
        overdue: !r.done && r.dueDate.toISOString().slice(0, 10) < today,
        note: await this.crypto.decrypt('RecallTask', 'note', r.id, r.noteEnc),
        done: r.done,
        doneAt: r.doneAt,
      })),
    );
  }

  async setRecallDone(actor: AuthUser, id: string, done: boolean) {
    const r = await this.prisma.recallTask.findUnique({ where: { id } });
    if (!r) throw AppException.notFound('Recall task');
    await this.access.assertOnly(actor, r.patientId, 'recalls.write', {
      resource: 'RecallTask',
      resourceId: id,
    });
    await this.prisma.recallTask.update({
      where: { id },
      data: { done, doneAt: done ? new Date() : null },
    });
    AuditContext.touch(r.patientId, { resource: 'RecallTask', resourceId: id, fields: ['done'] });
    return { id, done };
  }
}
