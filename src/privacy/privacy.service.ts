import { Injectable } from '@nestjs/common';
import JSZip from 'jszip';
import { randomUUID } from 'node:crypto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { AuditContext } from '../audit/audit-context';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { CryptoService } from '../crypto/crypto.service';
import { EXTENSION, type AllowedMime } from '../documents/file-type';
import { NotifyService } from '../notify/notify.service';
import { PatientsService } from '../patients/patients.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';

/** Wraps text into lines that fit the page width (Helvetica 11 pt, ~90 characters). */
function wrap(text: string, width = 90): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if ((line + ' ' + word).trim().length > width) {
        out.push(line);
        line = word;
      } else line = (line + ' ' + word).trim();
    }
    out.push(line);
  }
  return out;
}

/** pdf-lib's standard fonts only encode WinAnsi; replace anything else. */
function winAnsi(s: string) {
  return s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7e\xa0-\xff\n]/g, '?');
}

@Injectable()
export class PrivacyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly patients: PatientsService,
    private readonly storage: StorageService,
    private readonly notify: NotifyService,
    private readonly auth: AuthService,
  ) {}

  async accessHistory(actor: AuthUser) {
    AuditContext.touch(actor.patientId!, { resource: 'AuditLog', resourceId: 'access-history' });
    return this.audit.accessHistory(actor.patientId!, actor.id);
  }

  /**
   * The patient's full record: record.json (everything the portal can show them) plus their
   * documents and shared visit summaries as PDFs, zipped, stored with SSE, 5-minute URL.
   */
  async export(actor: AuthUser) {
    const patientId = actor.patientId!;
    const patient = await this.prisma.patient.findUniqueOrThrow({
      where: { id: patientId },
      include: { user: { select: { id: true, emailEnc: true } } },
    });
    const zip = new JSZip();

    const appointments = await this.prisma.appointment.findMany({
      where: { patientId },
      orderBy: { startsAt: 'asc' },
      include: { provider: { select: { displayName: true } }, service: { select: { name: true } } },
    });
    const intake = await this.prisma.intakeSubmission.findMany({
      where: { patientId },
      include: { template: { select: { name: true } } },
    });
    const documents = await this.prisma.document.findMany({
      where: {
        patientId,
        scanStatus: 'CLEAN',
        OR: [{ uploadedById: actor.id }, { sharedWithPatient: true }],
      },
    });
    const summaries = await this.prisma.visitSummary.findMany({
      where: { patientId, sharedAt: { not: null } },
      include: {
        encounter: {
          select: {
            provider: { select: { displayName: true } },
            appointment: { select: { startsAt: true } },
          },
        },
      },
    });
    const threads = await this.prisma.thread.findMany({
      where: { patientId },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
    });

    const docEntries = [];
    for (const d of documents) {
      const fileName = await this.crypto.decrypt('Document', 'fileName', d.id, d.fileNameEnc);
      const path = `documents/${d.createdAt.toISOString().slice(0, 10)}-${d.id.slice(0, 8)}.${EXTENSION[d.mime as AllowedMime] ?? 'bin'}`;
      zip.file(path, await this.storage.get(d.fileKey));
      docEntries.push({ id: d.id, category: d.category, fileName, path, createdAt: d.createdAt });
    }
    const summaryEntries = [];
    for (const s of summaries) {
      const content = await this.crypto.decrypt('VisitSummary', 'content', s.id, s.contentEnc);
      const visit = s.encounter.appointment.startsAt.toISOString().slice(0, 10);
      const path = `visit-summaries/${visit}-${s.id.slice(0, 8)}.pdf`;
      zip.file(
        path,
        await this.summaryPdf(
          `Visit summary — ${visit}`,
          `${s.encounter.provider.displayName}`,
          content,
        ),
      );
      summaryEntries.push({
        id: s.id,
        visitDate: visit,
        provider: s.encounter.provider.displayName,
        sharedAt: s.sharedAt,
        content,
        path,
      });
    }

    const record = {
      exportedAt: new Date().toISOString(),
      notice:
        'Your ClinicDesk record from Riverside Family Health. Clinical notes written by your care team are available on request from the clinic.',
      profile: await this.patients.demographics(patient),
      appointments: await Promise.all(
        appointments.map(async (a) => ({
          id: a.id,
          startsAt: a.startsAt,
          endsAt: a.endsAt,
          status: a.status,
          mode: a.mode,
          provider: a.provider.displayName,
          service: a.service.name,
          reason: await this.crypto.decryptOptional('Appointment', 'reason', a.id, a.reasonEnc),
        })),
      ),
      intakeForms: await Promise.all(
        intake.map(async (s) => ({
          form: s.template.name,
          version: s.templateVersion,
          completedAt: s.completedAt,
          answers: await this.crypto.decryptJson('IntakeSubmission', 'answers', s.id, s.answersEnc),
        })),
      ),
      documents: docEntries,
      visitSummaries: summaryEntries,
      messages: await Promise.all(
        threads.map(async (t) => ({
          subject: await this.crypto.decrypt('Thread', 'subject', t.id, t.subjectEnc),
          messages: await Promise.all(
            t.messages.map(async (m) => ({
              from: m.senderName,
              at: m.createdAt,
              body: await this.crypto.decrypt('MessageItem', 'body', m.id, m.bodyEnc),
            })),
          ),
        })),
      ),
      accessHistory: await this.audit.accessHistory(patientId, actor.id, 10_000),
    };
    zip.file('record.json', JSON.stringify(record, null, 2));
    const body = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });

    const exportId = randomUUID();
    const key = `exports/${patientId}/${exportId}.zip`;
    await this.storage.put(key, body, 'application/zip');
    const signed = await this.storage.presign(key, {
      fileName: `clinicdesk-record-${new Date().toISOString().slice(0, 10)}.zip`,
      contentType: 'application/zip',
    });
    AuditContext.touch(patientId, {
      resource: 'Patient',
      resourceId: exportId,
      fields: [
        'profile',
        'appointments',
        'intake',
        'documents',
        'visitSummaries',
        'messages',
        'accessHistory',
      ],
    });
    return {
      ...signed,
      sizeBytes: body.length,
      files: docEntries.length + summaryEntries.length + 1,
    };
  }

  private async summaryPdf(title: string, provider: string, content: string) {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    let page = pdf.addPage([612, 792]);
    let y = 740;
    page.drawText('Riverside Family Health', { x: 56, y, size: 10, font });
    y -= 24;
    page.drawText(winAnsi(title), { x: 56, y, size: 16, font: bold });
    y -= 18;
    page.drawText(winAnsi(provider), { x: 56, y, size: 11, font });
    y -= 28;
    for (const line of wrap(winAnsi(content))) {
      if (y < 60) {
        page = pdf.addPage([612, 792]);
        y = 740;
      }
      page.drawText(line, { x: 56, y, size: 11, font });
      y -= 15;
    }
    return Buffer.from(await pdf.save());
  }

  // ---------- deletion requests ----------

  async requestDeletion(actor: AuthUser, reason?: string) {
    const pending = await this.prisma.deletionRequest.findFirst({
      where: { patientId: actor.patientId!, status: 'PENDING' },
    });
    if (pending) throw AppException.conflict('You already have a pending deletion request');
    const id = randomUUID();
    const row = await this.prisma.deletionRequest.create({
      data: {
        id,
        patientId: actor.patientId!,
        reasonEnc: this.crypto.encryptOptional('DeletionRequest', 'reason', id, reason),
      },
    });
    AuditContext.touch(actor.patientId!, {
      resource: 'DeletionRequest',
      resourceId: id,
      fields: ['reason'],
    });
    return { id: row.id, status: row.status, createdAt: row.createdAt };
  }

  async myDeletionRequests(actor: AuthUser) {
    AuditContext.touch(actor.patientId!, { resource: 'DeletionRequest' });
    const rows = await this.prisma.deletionRequest.findMany({
      where: { patientId: actor.patientId! },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
      decisionNote: r.decisionNote,
    }));
  }

  async pendingDeletions() {
    const rows = await this.prisma.deletionRequest.findMany({
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 100,
      include: { patient: { select: { id: true, firstName: true, lastName: true } } },
    });
    AuditContext.touchMany(
      rows.map((r) => r.patientId),
      { resource: 'DeletionRequest', fields: ['name', 'reason'] },
    );
    return Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        patient: { id: r.patient.id, name: `${r.patient.firstName} ${r.patient.lastName}` },
        reason: await this.crypto.decryptOptional('DeletionRequest', 'reason', r.id, r.reasonEnc),
        status: r.status,
        createdAt: r.createdAt,
        decidedAt: r.decidedAt,
        decisionNote: r.decisionNote,
      })),
    );
  }

  /**
   * Approval soft-deletes the portal account: sign-in stops, sessions end, future visits are
   * cancelled. The medical record itself is retained (record-retention rules).
   */
  async decide(actor: AuthUser, id: string, approve: boolean, note?: string) {
    const req = await this.prisma.deletionRequest.findUnique({
      where: { id },
      include: { patient: true },
    });
    if (!req) throw AppException.notFound('Deletion request');
    if (req.status !== 'PENDING') throw AppException.conflict('This request was already decided');
    if (req.patient.userId) await this.notify.toUser(req.patient.userId, 'deletionDecided');
    await this.prisma.$transaction(async (tx) => {
      await tx.deletionRequest.update({
        where: { id },
        data: {
          status: approve ? 'APPROVED' : 'REJECTED',
          decidedById: actor.id,
          decidedAt: new Date(),
          decisionNote: note ?? null,
        },
      });
      if (approve && req.patient.userId) {
        await tx.user.update({
          where: { id: req.patient.userId },
          data: { deletedAt: new Date() },
        });
        await tx.appointment.updateMany({
          where: { patientId: req.patientId, status: 'BOOKED', startsAt: { gt: new Date() } },
          data: { status: 'CANCELLED', cancelledAt: new Date() },
        });
      }
    });
    if (approve && req.patient.userId)
      await this.auth.revokeAllSessions(req.patient.userId, 'account deleted');
    AuditContext.touch(req.patientId, {
      resource: 'DeletionRequest',
      resourceId: id,
      action: approve ? 'DELETE' : 'UPDATE',
      fields: ['status'],
    });
    return { id, status: approve ? 'APPROVED' : 'REJECTED' };
  }
}
