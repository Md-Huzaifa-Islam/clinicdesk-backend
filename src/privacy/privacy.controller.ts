import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AuditPhi, CurrentUser, Require } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { ownPatient } from '../patients/patients.controller';
import { deletionDecisionSchema, deletionRequestSchema } from '../shared';
import { PrivacyService } from './privacy.service';

class DeletionRequestDto extends createZodDto(deletionRequestSchema) {}
class DecisionDto extends createZodDto(deletionDecisionSchema) {}
const uuid = new ParseUUIDPipe({ version: '4' });

@ApiTags('patient portal')
@ApiBearerAuth()
@Controller('me')
export class PrivacyController {
  constructor(private readonly privacy: PrivacyService) {}

  @Require('audit.read')
  @AuditPhi('AuditLog', 'READ')
  @Get('access-history')
  @ApiOperation({
    summary: 'Who accessed my record and when (from the audit log), excluding my own activity',
  })
  accessHistory(@CurrentUser() user: AuthUser) {
    ownPatient(user);
    return this.privacy.accessHistory(user);
  }

  @Require('privacy.export')
  @AuditPhi('Patient', 'EXPORT')
  @Post('export')
  @HttpCode(200)
  @ApiOperation({
    summary: 'ZIP of my record (record.json + documents + visit summary PDFs); 5-minute URL',
  })
  export(@CurrentUser() user: AuthUser) {
    ownPatient(user);
    return this.privacy.export(user);
  }

  @Require('privacy.export')
  @AuditPhi('DeletionRequest', 'CREATE')
  @Post('deletion-request')
  requestDeletion(@CurrentUser() user: AuthUser, @Body() body: DeletionRequestDto) {
    ownPatient(user);
    return this.privacy.requestDeletion(user, body.reason);
  }

  @Require('privacy.export')
  @AuditPhi('DeletionRequest', 'READ')
  @Get('deletion-request')
  myRequests(@CurrentUser() user: AuthUser) {
    ownPatient(user);
    return this.privacy.myDeletionRequests(user);
  }
}

@ApiTags('admin: privacy')
@ApiBearerAuth()
@Controller('admin/deletion-requests')
export class DeletionAdminController {
  constructor(private readonly privacy: PrivacyService) {}

  @Require('admin.manage')
  @AuditPhi('DeletionRequest', 'READ')
  @Get()
  list() {
    return this.privacy.pendingDeletions();
  }

  @Require('admin.manage')
  @AuditPhi('DeletionRequest', 'UPDATE')
  @Post(':id/decision')
  @HttpCode(200)
  decide(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() body: DecisionDto) {
    return this.privacy.decide(user, id, body.approve, body.note);
  }
}
