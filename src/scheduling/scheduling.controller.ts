import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AuditPhi, CurrentUser, StaffOnly, NotPhi, Public, Require } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { ownPatient } from '../patients/patients.controller';
import {
  availabilityQuerySchema,
  bookAppointmentSchema,
  calendarQuerySchema,
  updateAppointmentSchema,
  waitlistCreateSchema,
  walkInSchema,
} from '../shared';
import { SchedulingService } from './scheduling.service';

class AvailabilityDto extends createZodDto(availabilityQuerySchema) {}
class BookDto extends createZodDto(bookAppointmentSchema) {}
class UpdateDto extends createZodDto(updateAppointmentSchema) {}
class CalendarDto extends createZodDto(calendarQuerySchema) {}
class WalkInDto extends createZodDto(walkInSchema) {}
class WaitlistDto extends createZodDto(waitlistCreateSchema) {}

const uuid = new ParseUUIDPipe({ version: '4' });

@ApiTags('scheduling')
@Controller()
export class CatalogController {
  constructor(private readonly scheduling: SchedulingService) {}

  @Public()
  @NotPhi('clinic service catalog')
  @Get('services')
  services() {
    return this.scheduling.services();
  }

  @Public()
  @NotPhi('public provider directory')
  @Get('providers')
  providers() {
    return this.scheduling.providers();
  }

  @ApiBearerAuth()
  @NotPhi('free slots only; never says who is booked')
  @Get('availability')
  @ApiOperation({
    summary: 'Free slots per day (clinic time zone). Patients see slots after the minimum notice.',
  })
  availability(@CurrentUser() user: AuthUser, @Query() q: AvailabilityDto) {
    return this.scheduling.availability(user, q);
  }
}

@ApiTags('scheduling')
@ApiBearerAuth()
@Controller('appointments')
export class AppointmentsController {
  constructor(private readonly scheduling: SchedulingService) {}

  @Require('appointments.write')
  @AuditPhi('Appointment', 'CREATE')
  @Post()
  @ApiOperation({
    summary:
      'Book. providerId "any" = first available. Double booking is impossible (DB exclusion constraint).',
  })
  book(@CurrentUser() user: AuthUser, @Body() body: BookDto) {
    return this.scheduling.book(user, body);
  }

  @Require('appointments.read')
  @AuditPhi('Appointment', 'READ')
  @Get()
  @ApiOperation({
    summary:
      'Calendar: providers get their own schedule, front desk and admin everyone (filter by providerId).',
  })
  calendar(@CurrentUser() user: AuthUser, @Query() q: CalendarDto) {
    return this.scheduling.calendar(user, q);
  }

  @Require('appointments.write')
  @AuditPhi('Appointment', 'CREATE')
  @Post('walk-in')
  walkIn(@CurrentUser() user: AuthUser, @Body() body: WalkInDto) {
    return this.scheduling.walkIn(user, body);
  }

  @Require('appointments.read')
  @AuditPhi('Appointment', 'READ')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.scheduling.get(user, id);
  }

  @Require('appointments.write')
  @AuditPhi('Appointment', 'UPDATE')
  @Patch(':id')
  @ApiOperation({
    summary: 'Cancel or reschedule. Patients must do it before the cancellation window.',
  })
  update(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() body: UpdateDto) {
    return body.action === 'cancel'
      ? this.scheduling.cancel(user, id)
      : this.scheduling.reschedule(user, id, body.startsAt!, body.providerId);
  }

  @Require('appointments.checkin')
  @AuditPhi('Appointment', 'UPDATE')
  @Post(':id/check-in')
  checkIn(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.scheduling.checkIn(user, id);
  }

  @Require('appointments.checkin')
  @AuditPhi('Appointment', 'UPDATE')
  @Post(':id/no-show')
  noShow(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.scheduling.noShow(user, id);
  }

  @Require('appointments.checkin')
  @AuditPhi('Appointment', 'UPDATE')
  @Post(':id/complete')
  complete(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.scheduling.complete(user, id);
  }
}

@ApiTags('patient portal')
@ApiBearerAuth()
@Controller('me')
export class MyAppointmentsController {
  constructor(private readonly scheduling: SchedulingService) {}

  @Require('appointments.read')
  @AuditPhi('Appointment', 'READ')
  @Get('appointments')
  mine(@CurrentUser() user: AuthUser) {
    ownPatient(user);
    return this.scheduling.mine(user);
  }
}

@StaffOnly()
@ApiTags('staff: patients')
@ApiBearerAuth()
@Controller('patients/:patientId/appointments')
export class PatientAppointmentsController {
  constructor(private readonly scheduling: SchedulingService) {}

  @Require('appointments.read')
  @AuditPhi('Appointment', 'READ')
  @Get()
  list(@CurrentUser() user: AuthUser, @Param('patientId', uuid) patientId: string) {
    return this.scheduling.forPatient(user, patientId);
  }
}

@StaffOnly()
@ApiTags('staff: waitlist')
@ApiBearerAuth()
@Controller('waitlist')
export class WaitlistController {
  constructor(private readonly scheduling: SchedulingService) {}

  @Require('appointments.read')
  @AuditPhi('WaitlistEntry', 'READ')
  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.scheduling.waitlist(user);
  }

  @Require('appointments.write')
  @AuditPhi('WaitlistEntry', 'CREATE')
  @Post()
  add(@CurrentUser() user: AuthUser, @Body() body: WaitlistDto) {
    return this.scheduling.addToWaitlist(user, body);
  }

  @Require('appointments.write')
  @AuditPhi('WaitlistEntry', 'DELETE')
  @Delete(':id')
  resolve(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.scheduling.resolveWaitlist(user, id);
  }
}
