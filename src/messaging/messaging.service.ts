import { Injectable } from '@nestjs/common';
import type { MessageItem, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AccessService } from '../access/access.service';
import { AuditContext } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { CryptoService } from '../crypto/crypto.service';
import { DocumentsService } from '../documents/documents.service';
import { NotifyService } from '../notify/notify.service';
import { PrismaService } from '../prisma/prisma.service';

/** Patient ↔ care team. "The other side" of a message decides read receipts and unread counts. */
function fromPatient(m: Pick<MessageItem, 'senderRole'>) {
  return m.senderRole === 'PATIENT';
}

@Injectable()
export class MessagingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly access: AccessService,
    private readonly documents: DocumentsService,
    private readonly notify: NotifyService,
  ) {}

  async threads(actor: AuthUser) {
    const scope = await this.access.patientFilter(actor, 'messages.read');
    const where: Prisma.ThreadWhereInput = scope ? { patient: scope } : {};
    const rows = await this.prisma.thread.findMany({
      where,
      orderBy: { lastMessageAt: 'desc' },
      take: 200,
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
        messages: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });
    const unread = await this.prisma.messageItem.groupBy({
      by: ['threadId'],
      where: {
        threadId: { in: rows.map((r) => r.id) },
        readAt: null,
        senderRole: actor.role === 'PATIENT' ? { not: 'PATIENT' } : 'PATIENT',
      },
      _count: true,
    });
    const unreadBy = new Map(unread.map((u) => [u.threadId, u._count]));
    AuditContext.touchMany(
      rows.map((r) => r.patientId),
      { fields: ['subject', 'body'] },
    );
    return Promise.all(
      rows.map(async (t) => {
        const last = t.messages[0];
        return {
          id: t.id,
          patient: { id: t.patient.id, name: `${t.patient.firstName} ${t.patient.lastName}` },
          subject: await this.crypto.decrypt('Thread', 'subject', t.id, t.subjectEnc),
          lastMessageAt: t.lastMessageAt,
          lastMessage: last
            ? {
                senderName: last.senderName,
                fromPatient: fromPatient(last),
                preview: (
                  await this.crypto.decrypt('MessageItem', 'body', last.id, last.bodyEnc)
                ).slice(0, 140),
              }
            : null,
          unread: unreadBy.get(t.id) ?? 0,
        };
      }),
    );
  }

  private async loadThread(
    actor: AuthUser,
    id: string,
    capability: 'messages.read' | 'messages.write',
  ) {
    const thread = await this.prisma.thread.findUnique({
      where: { id },
      include: { patient: { select: { id: true, firstName: true, lastName: true } } },
    });
    if (!thread) throw AppException.notFound('Thread');
    await this.access.assertOnly(actor, thread.patientId, capability, {
      resource: 'Thread',
      resourceId: id,
    });
    return thread;
  }

  /** Opens a thread and stamps read receipts on the other side's messages. */
  async thread(actor: AuthUser, id: string) {
    const thread = await this.loadThread(actor, id, 'messages.read');
    const now = new Date();
    await this.prisma.messageItem.updateMany({
      where: {
        threadId: id,
        readAt: null,
        senderRole: actor.role === 'PATIENT' ? { not: 'PATIENT' } : 'PATIENT',
      },
      data: { readAt: now },
    });
    const messages = await this.prisma.messageItem.findMany({
      where: { threadId: id },
      orderBy: { createdAt: 'asc' },
    });
    AuditContext.touch(thread.patientId, {
      resource: 'Thread',
      resourceId: id,
      fields: ['subject', 'body'],
    });
    return {
      id: thread.id,
      patient: {
        id: thread.patient.id,
        name: `${thread.patient.firstName} ${thread.patient.lastName}`,
      },
      subject: await this.crypto.decrypt('Thread', 'subject', thread.id, thread.subjectEnc),
      messages: await Promise.all(
        messages.map(async (m) => ({
          id: m.id,
          senderId: m.senderId,
          senderName: m.senderName,
          senderRole: m.senderRole,
          fromPatient: fromPatient(m),
          mine: m.senderId === actor.id,
          body: await this.crypto.decrypt('MessageItem', 'body', m.id, m.bodyEnc),
          attachment: m.attachmentDocId ? await this.attachmentView(m.attachmentDocId) : null,
          readAt: m.readAt,
          createdAt: m.createdAt,
        })),
      ),
    };
  }

  private async attachmentView(docId: string) {
    const doc = await this.prisma.document.findUnique({ where: { id: docId } });
    return doc
      ? {
          id: doc.id,
          fileName: await this.crypto.decrypt('Document', 'fileName', doc.id, doc.fileNameEnc),
          mime: doc.mime,
          size: doc.size,
        }
      : null;
  }

  /** An attachment must be a clean document of the same patient that the sender may read. */
  private async checkAttachment(actor: AuthUser, patientId: string, docId?: string) {
    if (!docId) return;
    const doc = await this.documents.authorizeRead(actor, docId);
    if (doc.patientId !== patientId || doc.scanStatus !== 'CLEAN')
      throw AppException.badRequest('That attachment cannot be used here');
    // Attaching a clinic document to a patient message shares it with the patient.
    if (actor.role !== 'PATIENT' && !doc.sharedWithPatient)
      await this.prisma.document.update({
        where: { id: docId },
        data: { sharedWithPatient: true },
      });
  }

  async createThread(
    actor: AuthUser,
    input: { subject: string; body: string; patientId?: string; attachmentDocId?: string },
  ) {
    if (actor.role === 'PATIENT' && input.patientId && input.patientId !== actor.patientId) {
      AuditContext.deny(input.patientId, {
        resource: 'Thread',
        reason: 'patient wrote to another record',
      });
      throw AppException.forbidden('Patients can only message about their own record');
    }
    const patientId = actor.role === 'PATIENT' ? actor.patientId! : input.patientId;
    if (!patientId)
      throw AppException.badRequest('patientId is required when staff start a thread');
    await this.access.assertOnly(actor, patientId, 'messages.write', { resource: 'Thread' });
    await this.checkAttachment(actor, patientId, input.attachmentDocId);
    const threadId = randomUUID();
    const messageId = randomUUID();
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.thread.create({
        data: {
          id: threadId,
          patientId,
          subjectEnc: this.crypto.encrypt('Thread', 'subject', threadId, input.subject),
          createdById: actor.id,
          lastMessageAt: now,
        },
      }),
      this.prisma.messageItem.create({
        data: this.message(actor, threadId, messageId, input.body, input.attachmentDocId, now),
      }),
    ]);
    AuditContext.touch(patientId, {
      resource: 'Thread',
      resourceId: threadId,
      action: 'CREATE',
      fields: ['subject', 'body'],
    });
    await this.notifyOtherSide(actor, patientId);
    return this.thread(actor, threadId);
  }

  async reply(
    actor: AuthUser,
    threadId: string,
    input: { body: string; attachmentDocId?: string },
  ) {
    const thread = await this.loadThread(actor, threadId, 'messages.write');
    await this.checkAttachment(actor, thread.patientId, input.attachmentDocId);
    const now = new Date();
    const id = randomUUID();
    await this.prisma.$transaction([
      this.prisma.messageItem.create({
        data: this.message(actor, threadId, id, input.body, input.attachmentDocId, now),
      }),
      this.prisma.thread.update({ where: { id: threadId }, data: { lastMessageAt: now } }),
    ]);
    AuditContext.touch(thread.patientId, {
      resource: 'MessageItem',
      resourceId: id,
      action: 'CREATE',
      fields: ['body'],
    });
    await this.notifyOtherSide(actor, thread.patientId);
    return { id, createdAt: now };
  }

  private message(
    actor: AuthUser,
    threadId: string,
    id: string,
    body: string,
    attachmentDocId: string | undefined,
    at: Date,
  ) {
    return {
      id,
      threadId,
      senderId: actor.id,
      senderRole: actor.role,
      senderName: actor.name,
      bodyEnc: this.crypto.encrypt('MessageItem', 'body', id, body),
      attachmentDocId: attachmentDocId ?? null,
      createdAt: at,
    };
  }

  /** "You have a new message, log in to view" — never the message itself. */
  private async notifyOtherSide(actor: AuthUser, patientId: string) {
    if (actor.role === 'PATIENT') await this.notify.toRole('FRONT_DESK', 'newPatientMessage');
    else await this.notify.toPatient(patientId, 'newMessage');
  }
}
