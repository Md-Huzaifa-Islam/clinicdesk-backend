import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AccessService } from '../access/access.service';
import { AppException } from '../common/app-exception';
import { AuditPhi, CurrentUser, StaffOnly, Require } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import {
  breakGlassSchema,
  careAssignmentSchema,
  createPatientSchema,
  patientSearchSchema,
  profileUpdateSchema,
} from '../shared';
import { PatientsService } from './patients.service';

class ProfileUpdateDto extends createZodDto(profileUpdateSchema) {}
class CreatePatientDto extends createZodDto(createPatientSchema) {}
class SearchDto extends createZodDto(patientSearchSchema) {}
class BreakGlassDto extends createZodDto(breakGlassSchema) {}
class CareAssignmentDto extends createZodDto(careAssignmentSchema) {}

const patientId = new ParseUUIDPipe({ version: '4' });

/** The signed-in patient's own record. */
@ApiTags('patient portal')
@ApiBearerAuth()
@Controller('me')
export class MeController {
  constructor(private readonly patients: PatientsService) {}

  @Require('demographics.read')
  @AuditPhi('Patient', 'READ')
  @Get('profile')
  profile(@CurrentUser() user: AuthUser) {
    return this.patients.getProfile(user, ownPatient(user));
  }

  @Require('demographics.write')
  @AuditPhi('Patient', 'UPDATE')
  @Patch('profile')
  update(@CurrentUser() user: AuthUser, @Body() body: ProfileUpdateDto) {
    return this.patients.updateProfile(user, ownPatient(user), body);
  }
}

@StaffOnly()
@ApiTags('staff: patients')
@ApiBearerAuth()
@Controller('patients')
export class PatientsController {
  constructor(
    private readonly patients: PatientsService,
    private readonly access: AccessService,
  ) {}

  @Require('patients.search')
  @AuditPhi('Patient', 'READ')
  @Get()
  @ApiOperation({
    summary:
      'Search by name prefix, email, phone or DOB (blind-index exact match). Providers see only their patients.',
  })
  search(@CurrentUser() user: AuthUser, @Query() q: SearchDto) {
    return this.patients.search(user, q.q, q.limit);
  }

  @Require('patients.register')
  @AuditPhi('Patient', 'CREATE')
  @Post()
  create(@Body() body: CreatePatientDto) {
    return this.patients.create(body);
  }

  @Require('demographics.read')
  @AuditPhi('Patient', 'READ')
  @Get(':patientId')
  @ApiOperation({ summary: 'Chart header. Providers need a care relationship (or break-glass).' })
  chart(@CurrentUser() user: AuthUser, @Param('patientId', patientId) id: string) {
    return this.patients.chart(user, id);
  }

  @Require('demographics.write')
  @AuditPhi('Patient', 'UPDATE')
  @Patch(':patientId')
  update(
    @CurrentUser() user: AuthUser,
    @Param('patientId', patientId) id: string,
    @Body() body: ProfileUpdateDto,
  ) {
    return this.patients.updateProfile(user, id, body);
  }

  @Require('breakGlass')
  @AuditPhi('Patient', 'BREAK_GLASS')
  @Post(':patientId/break-glass')
  @ApiOperation({
    summary: 'Emergency access for 60 minutes. Needs a typed reason; flagged in the audit log.',
  })
  breakGlass(
    @CurrentUser() user: AuthUser,
    @Param('patientId', patientId) id: string,
    @Body() body: BreakGlassDto,
  ) {
    return this.access.breakGlass(user, id, body.reason);
  }

  @Require('careTeam.manage')
  @AuditPhi('CareAssignment', 'CREATE')
  @Post(':patientId/care-assignments')
  assign(
    @CurrentUser() user: AuthUser,
    @Param('patientId', patientId) id: string,
    @Body() body: CareAssignmentDto,
  ) {
    return this.patients.assignCare(user, id, body.providerId, body.reason);
  }
}

export function ownPatient(user: AuthUser): string {
  if (!user.patientId) throw AppException.forbidden('Only patients have a portal record');
  return user.patientId;
}
