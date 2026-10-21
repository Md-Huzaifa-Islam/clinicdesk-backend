import { Inject, Injectable } from '@nestjs/common';
import type { Document, DocumentCategory } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { AccessService } from '../access/access.service';
import { AuditContext } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { CryptoService } from '../crypto/crypto.service';
import { NotifyService } from '../notify/notify.service';
import { PrismaService } from '../prisma/prisma.service';
import { ERROR_CODES, isClinicalCategory } from '../shared';
import { Scanner } from '../storage/scanner';
import { StorageService } from '../storage/storage.service';
import { cleanFileName, sniffMime } from './file-type';

export interface UploadedFile {
  buffer: Buffer;
  originalname?: string;
  size: number;
}

/** Categories a patient may upload themselves (lab results from elsewhere, ID, insurance card). */
const PATIENT_UPLOAD_CATEGORIES: DocumentCategory[] = ['LAB', 'ID', 'INSURANCE', 'OTHER'];

@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly access: AccessService,
    private readonly storage: StorageService,
    private readonly scanner: Scanner,
    private readonly notify: NotifyService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async view(d: Document) {
    return {
      id: d.id,
      patientId: d.patientId,
      category: d.category,
      fileName: await this.crypto.decrypt('Document', 'fileName', d.id, d.fileNameEnc),
      mime: d.mime,
      size: d.size,
      scanStatus: d.scanStatus,
      sharedWithPatient: d.sharedWithPatient,
      uploadedById: d.uploadedById,
      createdAt: d.createdAt,
    };
  }

  /**
   * Validates (size, magic bytes), scans, encrypts the name, and stores the bytes with SSE.
   * Infected files are kept only as a quarantine record: their bytes are never stored.
   */
  async upload(
    actor: AuthUser,
    patientId: string,
    file: UploadedFile | undefined,
    category: DocumentCategory,
    sharedWithPatient = false,
    opts: { skipAccess?: boolean } = {},
  ) {
    if (!opts.skipAccess) {
      const grant = await this.access.assertOnly(actor, patientId, 'documents.write', {
        resource: 'Document',
        fields: ['file'],
      });
      if (grant.via === 'nonClinical' && isClinicalCategory(category)) {
        AuditContext.deny(patientId, {
          resource: 'Document',
          reason: `front desk cannot upload ${category}`,
        });
        throw AppException.forbidden('Front desk can only handle non-clinical documents');
      }
      if (actor.role === 'PATIENT' && !PATIENT_UPLOAD_CATEGORIES.includes(category)) {
        throw AppException.badRequest(
          'Patients can upload lab results, ID, insurance cards or other documents',
        );
      }
    }
    if (!file || file.size === 0)
      throw AppException.badRequest('Attach a file', undefined, ERROR_CODES.FILE_REJECTED);
    if (file.size > this.env.MAX_UPLOAD_MB * 1024 * 1024) {
      throw AppException.badRequest(
        `Files can be at most ${this.env.MAX_UPLOAD_MB} MB`,
        undefined,
        ERROR_CODES.FILE_REJECTED,
      );
    }
    const mime = sniffMime(file.buffer);
    if (!mime)
      throw AppException.badRequest(
        'Only PDF, JPG and PNG files are accepted',
        undefined,
        ERROR_CODES.FILE_REJECTED,
      );

    const id = randomUUID();
    const fileName = cleanFileName(file.originalname, mime);
    const base = {
      id,
      patientId,
      uploadedById: actor.id,
      category,
      fileNameEnc: this.crypto.encrypt('Document', 'fileName', id, fileName),
      mime,
      size: file.size,
      sha256: createHash('sha256').update(file.buffer).digest('hex'),
      sharedWithPatient: actor.role === 'PATIENT' ? false : sharedWithPatient,
    };
    const scan = await this.scanner.scan(file.buffer);
    if (!scan.clean) {
      await this.prisma.document.create({
        data: {
          ...base,
          fileKey: `quarantine/${id}`,
          scanStatus: 'INFECTED',
          scanDetail: scan.detail,
        },
      });
      // Written as DENIED: the request fails, and the interceptor records refusals on failure.
      AuditContext.deny(patientId, {
        resource: 'Document',
        resourceId: id,
        fields: ['file'],
        reason: `rejected by scanner: ${scan.detail}`,
      });
      throw new AppException(
        ERROR_CODES.FILE_REJECTED,
        'This file failed the malware scan and was not stored',
        422,
        { scan: scan.detail },
      );
    }
    const fileKey = `patients/${patientId}/${id}`;
    await this.storage.put(fileKey, file.buffer, mime);
    const doc = await this.prisma.document.create({
      data: { ...base, fileKey, scanStatus: 'CLEAN', scanDetail: scan.detail },
    });
    AuditContext.touch(patientId, { resource: 'Document', resourceId: id, fields: ['file'] });
    if (doc.sharedWithPatient) await this.notify.toPatient(patientId, 'documentShared');
    return this.view(doc);
  }

  /** The patient's portal list: their own uploads plus documents the clinic shared. */
  async mine(actor: AuthUser) {
    const rows = await this.prisma.document.findMany({
      where: {
        patientId: actor.patientId!,
        scanStatus: 'CLEAN',
        OR: [{ uploadedById: actor.id }, { sharedWithPatient: true }],
      },
      orderBy: { createdAt: 'desc' },
    });
    AuditContext.touch(actor.patientId!, { resource: 'Document', fields: ['fileName'] });
    return Promise.all(rows.map((r) => this.view(r)));
  }

  async forPatient(actor: AuthUser, patientId: string) {
    const grant = await this.access.assert(actor, patientId, 'documents.read', {
      resource: 'Document',
      fields: ['fileName'],
    });
    const rows = await this.prisma.document.findMany({
      where: {
        patientId,
        ...(grant.via === 'nonClinical' ? { category: { notIn: ['LAB', 'CLINICAL'] } } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(rows.map((r) => this.view(r)));
  }

  /** Loads a document and enforces who may see it (patients: own uploads + shared only). */
  async authorizeRead(actor: AuthUser, id: string): Promise<Document> {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw AppException.notFound('Document');
    const grant = await this.access.assertOnly(actor, doc.patientId, 'documents.read', {
      resource: 'Document',
      resourceId: id,
      fields: ['file'],
    });
    const hidden =
      (grant.via === 'own' && doc.uploadedById !== actor.id && !doc.sharedWithPatient) ||
      (grant.via === 'nonClinical' && isClinicalCategory(doc.category));
    if (hidden) {
      AuditContext.deny(doc.patientId, {
        resource: 'Document',
        resourceId: id,
        reason: 'document not visible to this role',
      });
      throw AppException.forbidden();
    }
    return doc;
  }

  /** A 5-minute pre-signed download URL. Every URL issued is an audited read. */
  async url(actor: AuthUser, id: string, inline: boolean) {
    const doc = await this.authorizeRead(actor, id);
    if (doc.scanStatus !== 'CLEAN')
      throw AppException.conflict('This file failed the malware scan and cannot be opened');
    const fileName = await this.crypto.decrypt('Document', 'fileName', doc.id, doc.fileNameEnc);
    const signed = await this.storage.presign(doc.fileKey, {
      fileName,
      contentType: doc.mime,
      inline,
    });
    AuditContext.touch(doc.patientId, { resource: 'Document', resourceId: id, fields: ['file'] });
    return signed;
  }

  async setShared(actor: AuthUser, id: string, shared: boolean) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw AppException.notFound('Document');
    if (actor.role === 'PATIENT') throw AppException.forbidden();
    const grant = await this.access.assertOnly(actor, doc.patientId, 'documents.write', {
      resource: 'Document',
      resourceId: id,
    });
    if (grant.via === 'nonClinical' && isClinicalCategory(doc.category))
      throw AppException.forbidden('Front desk can only handle non-clinical documents');
    const updated = await this.prisma.document.update({
      where: { id },
      data: { sharedWithPatient: shared },
    });
    AuditContext.touch(doc.patientId, {
      resource: 'Document',
      resourceId: id,
      fields: ['sharedWithPatient'],
    });
    if (shared && !doc.sharedWithPatient)
      await this.notify.toPatient(doc.patientId, 'documentShared');
    return this.view(updated);
  }
}
