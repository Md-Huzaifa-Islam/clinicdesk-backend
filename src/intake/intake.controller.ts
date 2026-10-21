import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { AuditPhi, CurrentUser, NotPhi, Require, StaffOnly } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { intakeSubmissionSchema, templateUpsertSchema } from '../shared';
import { IntakeService } from './intake.service';

class SubmissionDto extends createZodDto(intakeSubmissionSchema) {}
class TemplateDto extends createZodDto(templateUpsertSchema) {}
class ActiveDto extends createZodDto(z.object({ active: z.boolean() })) {}

const uuid = new ParseUUIDPipe({ version: '4' });

@ApiTags('patient portal')
@ApiBearerAuth()
@Controller()
export class IntakeController {
  constructor(private readonly intake: IntakeService) {}

  @Require('intake.write')
  @AuditPhi('IntakeSubmission', 'READ')
  @Get('me/intake/:appointmentId')
  @ApiOperation({ summary: 'Forms required for a visit, with any answers already given' })
  forms(@CurrentUser() user: AuthUser, @Param('appointmentId', uuid) appointmentId: string) {
    return this.intake.forAppointment(user, appointmentId);
  }

  @Require('intake.write')
  @AuditPhi('IntakeSubmission', 'CREATE')
  @Post('intake-submissions')
  @ApiOperation({
    summary:
      'Submit (or update before the visit) one form; a drawn signature is stored as a CONSENT document',
  })
  submit(@CurrentUser() user: AuthUser, @Body() body: SubmissionDto) {
    return this.intake.submit(user, body);
  }

  @StaffOnly()
  @Require('intake.read')
  @AuditPhi('IntakeSubmission', 'READ')
  @Get('patients/:patientId/intake')
  forPatient(@CurrentUser() user: AuthUser, @Param('patientId', uuid) patientId: string) {
    return this.intake.forPatient(user, patientId);
  }
}

@ApiTags('admin: intake forms')
@ApiBearerAuth()
@Controller('intake-templates')
export class IntakeTemplatesController {
  constructor(private readonly intake: IntakeService) {}

  @Require('admin.manage')
  @NotPhi('form definitions, no answers')
  @Get()
  list() {
    return this.intake.templates();
  }

  @Require('admin.manage')
  @NotPhi('form definitions, no answers')
  @Get(':key')
  get(@Param('key') key: string) {
    return this.intake.template(key);
  }

  @Require('admin.manage')
  @NotPhi('form definitions, no answers')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() body: TemplateDto) {
    return this.intake.createTemplate(user, body);
  }

  @Require('admin.manage')
  @NotPhi('form definitions, no answers')
  @Put(':key')
  @ApiOperation({
    summary: 'Save a new version (old versions stay for the answers that used them)',
  })
  save(@CurrentUser() user: AuthUser, @Param('key') key: string, @Body() body: TemplateDto) {
    return this.intake.saveVersion(user, key, body);
  }

  @Require('admin.manage')
  @NotPhi('form definitions, no answers')
  @Patch(':key')
  setActive(@Param('key') key: string, @Body() body: ActiveDto) {
    return this.intake.setActive(key, body.active);
  }
}
