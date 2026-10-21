import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AuditPhi, CurrentUser, StaffOnly, Require } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { ownPatient } from '../patients/patients.controller';
import {
  encounterAmendSchema,
  encounterCreateSchema,
  encounterUpdateSchema,
  recallCreateSchema,
  recallUpdateSchema,
  visitSummaryCreateSchema,
} from '../shared';
import { ClinicalService } from './clinical.service';

class EncounterCreateDto extends createZodDto(encounterCreateSchema) {}
class EncounterUpdateDto extends createZodDto(encounterUpdateSchema) {}
class AmendDto extends createZodDto(encounterAmendSchema) {}
class SummaryDto extends createZodDto(visitSummaryCreateSchema) {}
class RecallDto extends createZodDto(recallCreateSchema) {}
class RecallUpdateDto extends createZodDto(recallUpdateSchema) {}
const uuid = new ParseUUIDPipe({ version: '4' });

@ApiTags('clinical')
@ApiBearerAuth()
@Controller('encounters')
export class EncountersController {
  constructor(private readonly clinical: ClinicalService) {}

  @Require('clinical.write')
  @AuditPhi('Encounter', 'CREATE')
  @Post()
  @ApiOperation({ summary: 'Start (or reopen) the SOAP note for one of your appointments' })
  start(@CurrentUser() user: AuthUser, @Body() body: EncounterCreateDto) {
    return this.clinical.start(user, body.appointmentId);
  }

  @Require('clinical.read')
  @AuditPhi('Encounter', 'READ')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.clinical.get(user, id);
  }

  @Require('clinical.write')
  @AuditPhi('Encounter', 'UPDATE')
  @Patch(':id')
  @ApiOperation({
    summary: 'Save the draft. Signed notes answer 409 (and the DB refuses the UPDATE too).',
  })
  save(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() body: EncounterUpdateDto,
  ) {
    return this.clinical.saveDraft(user, id, body.soap);
  }

  @Require('clinical.write')
  @AuditPhi('Encounter', 'UPDATE')
  @Post(':id/sign')
  sign(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.clinical.sign(user, id);
  }

  @Require('clinical.write')
  @AuditPhi('Encounter', 'CREATE')
  @Post(':id/amend')
  @ApiOperation({
    summary: 'New version prefilled from the signed note; the signed version never changes',
  })
  amend(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() body: AmendDto) {
    return this.clinical.amend(user, id, body.reason);
  }
}

@ApiTags('clinical')
@ApiBearerAuth()
@Controller()
export class SummariesController {
  constructor(private readonly clinical: ClinicalService) {}

  @Require('clinical.write')
  @AuditPhi('VisitSummary', 'CREATE')
  @Post('visit-summaries')
  create(@CurrentUser() user: AuthUser, @Body() body: SummaryDto) {
    return this.clinical.createSummary(user, body);
  }

  @Require('clinical.write')
  @AuditPhi('VisitSummary', 'UPDATE')
  @Post('visit-summaries/:id/share')
  share(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.clinical.shareSummary(user, id);
  }

  @Require('summaries.read')
  @AuditPhi('VisitSummary', 'READ')
  @Get('me/visit-summaries')
  mine(@CurrentUser() user: AuthUser) {
    ownPatient(user);
    return this.clinical.mySummaries(user);
  }

  @Require('summaries.read')
  @AuditPhi('VisitSummary', 'READ')
  @Get('me/visit-summaries/:id')
  @ApiOperation({ summary: 'Read a shared summary (marks it read)' })
  mineOne(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    ownPatient(user);
    return this.clinical.mySummary(user, id);
  }

  @StaffOnly()
  @Require('summaries.read')
  @AuditPhi('VisitSummary', 'READ')
  @Get('patients/:patientId/visit-summaries')
  forPatient(@CurrentUser() user: AuthUser, @Param('patientId', uuid) patientId: string) {
    return this.clinical.summariesForPatient(user, patientId);
  }

  @StaffOnly()
  @Require('clinical.read')
  @AuditPhi('Encounter', 'READ')
  @Get('patients/:patientId/encounters')
  encounters(@CurrentUser() user: AuthUser, @Param('patientId', uuid) patientId: string) {
    return this.clinical.forPatient(user, patientId);
  }
}

@StaffOnly()
@ApiTags('staff: recalls')
@ApiBearerAuth()
@Controller('recalls')
export class RecallsController {
  constructor(private readonly clinical: ClinicalService) {}

  @Require('recalls.read')
  @AuditPhi('RecallTask', 'READ')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query('status') status?: string) {
    return this.clinical.recalls(user, status === 'done' ? 'done' : 'open');
  }

  @Require('recalls.write')
  @AuditPhi('RecallTask', 'CREATE')
  @Post()
  @ApiOperation({ summary: 'Order a follow-up ("see me in 3 months")' })
  create(@CurrentUser() user: AuthUser, @Body() body: RecallDto) {
    return this.clinical.createRecall(user, body);
  }

  @Require('recalls.write')
  @AuditPhi('RecallTask', 'UPDATE')
  @Patch(':id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() body: RecallUpdateDto,
  ) {
    return this.clinical.setRecallDone(user, id, body.done);
  }
}
