import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AuditPhi, CurrentUser, StaffOnly, Require } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { env } from '../config/env';
import { ownPatient } from '../patients/patients.controller';
import { documentShareSchema, documentUploadSchema } from '../shared';
import { DocumentsService, type UploadedFile as Upload } from './documents.service';

class UploadDto extends createZodDto(documentUploadSchema) {}
class ShareDto extends createZodDto(documentShareSchema) {}

const uuid = new ParseUUIDPipe({ version: '4' });
// One byte over the limit so the service (not multer) produces the friendly error.
const upload = FileInterceptor('file', {
  limits: { fileSize: env().MAX_UPLOAD_MB * 1024 * 1024 + 1, files: 1 },
});

@ApiTags('patient portal')
@ApiBearerAuth()
@Controller('me/documents')
export class MyDocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Require('documents.read')
  @AuditPhi('Document', 'READ')
  @Get()
  list(@CurrentUser() user: AuthUser) {
    ownPatient(user);
    return this.documents.mine(user);
  }

  @Require('documents.write')
  @AuditPhi('Document', 'CREATE')
  @Post()
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(upload)
  @ApiOperation({
    summary:
      'Upload a PDF/JPG/PNG (10 MB). Type checked by magic bytes; malware-scanned before storage.',
  })
  create(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Upload | undefined,
    @Body() body: UploadDto,
  ) {
    return this.documents.upload(user, ownPatient(user), file, body.category);
  }
}

@StaffOnly()
@ApiTags('staff: patients')
@ApiBearerAuth()
@Controller('patients/:patientId/documents')
export class PatientDocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Require('documents.read')
  @AuditPhi('Document', 'READ')
  @Get()
  list(@CurrentUser() user: AuthUser, @Param('patientId', uuid) patientId: string) {
    return this.documents.forPatient(user, patientId);
  }

  @Require('documents.write')
  @AuditPhi('Document', 'CREATE')
  @Post()
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(upload)
  create(
    @CurrentUser() user: AuthUser,
    @Param('patientId', uuid) patientId: string,
    @UploadedFile() file: Upload | undefined,
    @Body() body: UploadDto,
  ) {
    return this.documents.upload(
      user,
      patientId,
      file,
      body.category,
      body.sharedWithPatient ?? false,
    );
  }
}

@ApiTags('documents')
@ApiBearerAuth()
@Controller('documents')
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Require('documents.read')
  @AuditPhi('Document', 'READ')
  @Get(':id/url')
  @ApiOperation({ summary: 'Pre-signed download URL, valid 5 minutes. Audited.' })
  url(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Query('inline') inline?: string,
  ) {
    return this.documents.url(user, id, inline === 'true');
  }

  @Require('documents.write')
  @AuditPhi('Document', 'UPDATE')
  @Patch(':id')
  share(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() body: ShareDto) {
    return this.documents.setShared(user, id, body.sharedWithPatient);
  }
}
