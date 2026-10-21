import { Injectable } from '@nestjs/common';
import type { IntakeFormTemplate, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { AccessService } from '../access/access.service';
import { AuditContext } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { CryptoService } from '../crypto/crypto.service';
import { DocumentsService } from '../documents/documents.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  validateAnswers,
  type FormAnswers,
  type FormSchema,
  type intakeSubmissionSchema,
  type templateUpsertSchema,
} from '../shared';

type TemplateInput = z.infer<typeof templateUpsertSchema>;

function slug(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'form'
  );
}

@Injectable()
export class IntakeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly access: AccessService,
    private readonly documents: DocumentsService,
  ) {}

  // ---------- templates (admin) ----------

  /** Latest version of every template. */
  async templates(): Promise<(IntakeFormTemplate & { versions: number })[]> {
    const rows = await this.prisma.intakeFormTemplate.findMany({
      orderBy: [{ key: 'asc' }, { version: 'desc' }],
    });
    const latest = new Map<string, IntakeFormTemplate & { versions: number }>();
    for (const r of rows) {
      const seen = latest.get(r.key);
      if (seen) seen.versions++;
      else latest.set(r.key, { ...r, versions: 1 });
    }
    return [...latest.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async template(key: string) {
    const versions = await this.prisma.intakeFormTemplate.findMany({
      where: { key },
      orderBy: { version: 'desc' },
    });
    if (versions.length === 0) throw AppException.notFound('Form');
    return {
      ...versions[0],
      history: versions.map((v) => ({
        id: v.id,
        version: v.version,
        createdAt: v.createdAt,
        active: v.active,
      })),
    };
  }

  async createTemplate(actor: AuthUser, input: TemplateInput) {
    let key = slug(input.name);
    if (await this.prisma.intakeFormTemplate.findFirst({ where: { key } }))
      key = `${key}-${randomUUID().slice(0, 6)}`;
    return this.prisma.intakeFormTemplate.create({
      data: {
        id: randomUUID(),
        key,
        version: 1,
        ...input,
        schema: input.schema as unknown as Prisma.InputJsonValue,
        createdById: actor.id,
      },
    });
  }

  /** Saving never edits a version in place: answers keep pointing at the form they answered. */
  async saveVersion(actor: AuthUser, key: string, input: TemplateInput) {
    return this.prisma.$transaction(async (tx) => {
      const latest = await tx.intakeFormTemplate.findFirst({
        where: { key },
        orderBy: { version: 'desc' },
      });
      if (!latest) throw AppException.notFound('Form');
      await tx.intakeFormTemplate.updateMany({ where: { key }, data: { active: false } });
      return tx.intakeFormTemplate.create({
        data: {
          id: randomUUID(),
          key,
          version: latest.version + 1,
          ...input,
          schema: input.schema as unknown as Prisma.InputJsonValue,
          createdById: actor.id,
        },
      });
    });
  }

  async setActive(key: string, active: boolean) {
    const latest = await this.prisma.intakeFormTemplate.findFirst({
      where: { key },
      orderBy: { version: 'desc' },
    });
    if (!latest) throw AppException.notFound('Form');
    return this.prisma.intakeFormTemplate.update({ where: { id: latest.id }, data: { active } });
  }

  /** Active templates that apply to a visit mode (latest version per key). */
  async requiredFor(mode: 'IN_PERSON' | 'TELEHEALTH') {
    const active = await this.prisma.intakeFormTemplate.findMany({
      where: { active: true, appliesTo: { in: ['ALL', mode] } },
      orderBy: [{ key: 'asc' }, { version: 'desc' }],
    });
    const seen = new Set<string>();
    return active.filter((t) => !seen.has(t.key) && seen.add(t.key));
  }

  // ---------- patient ----------

  private async ownAppointment(actor: AuthUser, appointmentId: string) {
    const appt = await this.prisma.appointment.findUnique({ where: { id: appointmentId } });
    if (!appt) throw AppException.notFound('Appointment');
    await this.access.assertOnly(actor, appt.patientId, 'intake.write', {
      resource: 'IntakeSubmission',
      resourceId: appointmentId,
    });
    return appt;
  }

  /** Forms the visit needs, with anything already answered. */
  async forAppointment(actor: AuthUser, appointmentId: string) {
    const appt = await this.ownAppointment(actor, appointmentId);
    const [templates, submissions] = await Promise.all([
      this.requiredFor(appt.mode),
      this.prisma.intakeSubmission.findMany({ where: { appointmentId } }),
    ]);
    AuditContext.touch(appt.patientId, { resourceId: appointmentId, fields: ['answers'] });
    return {
      appointment: { id: appt.id, startsAt: appt.startsAt, mode: appt.mode, status: appt.status },
      editable: this.editable(appt),
      forms: await Promise.all(
        templates.map(async (t) => {
          const sub = submissions.find((s) => s.templateKey === t.key);
          return {
            templateId: t.id,
            key: t.key,
            name: t.name,
            description: t.description,
            version: t.version,
            schema: t.schema as unknown as FormSchema,
            submission: sub
              ? {
                  id: sub.id,
                  templateVersion: sub.templateVersion,
                  completedAt: sub.completedAt,
                  hasSignature: Boolean(sub.signatureFileId),
                  answers: (await this.crypto.decryptJson(
                    'IntakeSubmission',
                    'answers',
                    sub.id,
                    sub.answersEnc,
                  )) as FormAnswers,
                }
              : null,
          };
        }),
      ),
    };
  }

  private editable(appt: { status: string; endsAt: Date }) {
    return ['BOOKED', 'CHECKED_IN'].includes(appt.status) && appt.endsAt > new Date();
  }

  async submit(actor: AuthUser, input: z.infer<typeof intakeSubmissionSchema>) {
    const appt = await this.ownAppointment(actor, input.appointmentId);
    if (!this.editable(appt))
      throw AppException.policy('Forms can only be filled in before the visit ends');
    const template = await this.prisma.intakeFormTemplate.findUnique({
      where: { id: input.templateId },
    });
    const required = await this.requiredFor(appt.mode);
    if (!template || !required.some((t) => t.id === template.id))
      throw AppException.badRequest(
        'This form is not required for this visit (it may have been updated: reload)',
      );

    const schema = template.schema as unknown as FormSchema;
    const existing = await this.prisma.intakeSubmission.findUnique({
      where: { appointmentId_templateKey: { appointmentId: appt.id, templateKey: template.key } },
    });
    // Updating answers keeps the signature already on file unless a new one is drawn.
    const errors = validateAnswers(schema, input.answers, {
      hasSignature: Boolean(input.signaturePng) || Boolean(existing?.signatureFileId),
    });
    if (Object.keys(errors).length > 0)
      throw AppException.badRequest('Some answers need attention', { fields: errors });

    let signatureFileId: string | null = null;
    if (input.signaturePng && schema.fields.some((f) => f.type === 'signature')) {
      const png = Buffer.from(input.signaturePng.split(',')[1], 'base64');
      const doc = await this.documents.upload(
        actor,
        appt.patientId,
        { buffer: png, originalname: `signature-${template.key}.png`, size: png.length },
        'CONSENT',
        false,
        { skipAccess: true },
      );
      signatureFileId = doc.id;
    }

    const id = existing?.id ?? randomUUID();
    const data = {
      templateId: template.id,
      templateVersion: template.version,
      answersEnc: this.crypto.encryptJson('IntakeSubmission', 'answers', id, input.answers),
      signatureFileId: signatureFileId ?? existing?.signatureFileId ?? null,
      completedAt: new Date(),
    };
    const sub = existing
      ? await this.prisma.intakeSubmission.update({ where: { id }, data })
      : await this.prisma.intakeSubmission.create({
          data: {
            id,
            appointmentId: appt.id,
            patientId: appt.patientId,
            templateKey: template.key,
            ...data,
          },
        });
    AuditContext.touch(appt.patientId, { resourceId: sub.id, fields: Object.keys(input.answers) });
    return {
      id: sub.id,
      completedAt: sub.completedAt,
      templateVersion: sub.templateVersion,
      hasSignature: Boolean(sub.signatureFileId),
    };
  }

  // ---------- staff ----------

  async forPatient(actor: AuthUser, patientId: string) {
    await this.access.assert(actor, patientId, 'intake.read', {
      resource: 'IntakeSubmission',
      fields: ['answers'],
    });
    const subs = await this.prisma.intakeSubmission.findMany({
      where: { patientId },
      orderBy: { completedAt: 'desc' },
      include: {
        template: true,
        appointment: { select: { id: true, startsAt: true, mode: true } },
      },
    });
    return Promise.all(
      subs.map(async (s) => ({
        id: s.id,
        appointment: s.appointment,
        form: {
          key: s.templateKey,
          name: s.template.name,
          version: s.templateVersion,
          schema: s.template.schema as unknown as FormSchema,
        },
        answers: (await this.crypto.decryptJson(
          'IntakeSubmission',
          'answers',
          s.id,
          s.answersEnc,
        )) as FormAnswers,
        signatureFileId: s.signatureFileId,
        completedAt: s.completedAt,
      })),
    );
  }
}
