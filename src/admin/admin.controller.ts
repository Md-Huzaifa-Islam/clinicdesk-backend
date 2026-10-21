import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { CurrentUser, NotPhi, Require } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { SettingsService } from '../settings/settings.service';
import {
  analyticsQuerySchema,
  policiesSchema,
  providerHoursSchema,
  serviceUpsertSchema,
  staffInviteSchema,
  staffUpdateSchema,
} from '../shared';
import { AdminService } from './admin.service';

class InviteDto extends createZodDto(staffInviteSchema) {}
class StaffUpdateDto extends createZodDto(staffUpdateSchema) {}
class ServiceDto extends createZodDto(serviceUpsertSchema) {}
class HoursDto extends createZodDto(providerHoursSchema) {}
class PoliciesDto extends createZodDto(policiesSchema) {}
class AnalyticsDto extends createZodDto(analyticsQuerySchema) {}
class ProviderProfileDto extends createZodDto(
  z.object({
    displayName: z.string().trim().min(1).max(80).optional(),
    specialty: z.string().trim().min(1).max(80).optional(),
    bio: z.string().trim().max(1000).optional(),
    color: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .optional(),
  }),
) {}
const uuid = new ParseUUIDPipe({ version: '4' });

@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly settings: SettingsService,
  ) {}

  @Require('admin.manage')
  @NotPhi('staff accounts, not patients')
  @Get('staff')
  staff() {
    return this.admin.staff();
  }

  @Require('admin.manage')
  @NotPhi('staff accounts, not patients')
  @Post('staff/invite')
  invite(@CurrentUser() user: AuthUser, @Body() body: InviteDto) {
    return this.admin.invite(user, body);
  }

  @Require('admin.manage')
  @NotPhi('staff accounts, not patients')
  @Patch('staff/:id')
  @ApiOperation({
    summary: 'Change role, deactivate, or reset MFA (all end the member’s sessions)',
  })
  updateStaff(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() body: StaffUpdateDto,
  ) {
    return this.admin.updateStaff(user, id, body);
  }

  @Require('admin.manage')
  @NotPhi('provider directory profile')
  @Patch('providers/:providerId')
  providerProfile(@Param('providerId', uuid) id: string, @Body() body: ProviderProfileDto) {
    return this.admin.updateProviderProfile(id, body);
  }

  @Require('admin.manage')
  @NotPhi('service catalog')
  @Get('services')
  services() {
    return this.admin.services();
  }

  @Require('admin.manage')
  @NotPhi('service catalog')
  @Post('services')
  createService(@Body() body: ServiceDto) {
    return this.admin.upsertService(null, body);
  }

  @Require('admin.manage')
  @NotPhi('service catalog')
  @Put('services/:id')
  updateService(@Param('id', uuid) id: string, @Body() body: ServiceDto) {
    return this.admin.upsertService(id, body);
  }

  @Require('admin.manage')
  @NotPhi('working hours')
  @Get('providers/:providerId/hours')
  hours(@Param('providerId', uuid) id: string) {
    return this.admin.hours(id);
  }

  @Require('admin.manage')
  @NotPhi('working hours')
  @Put('providers/:providerId/hours')
  setHours(@Param('providerId', uuid) id: string, @Body() body: HoursDto) {
    return this.admin.setHours(id, body);
  }

  @Require('admin.manage')
  @NotPhi('clinic policies')
  @Put('settings/policies')
  updatePolicies(@Body() body: PoliciesDto) {
    return this.settings.updatePolicies(body);
  }

  @Require('admin.manage')
  @NotPhi('aggregate counts and rates only')
  @Get('analytics')
  analytics(@Query() q: AnalyticsDto) {
    return this.admin.analytics(q.days);
  }
}

@ApiTags('settings')
@ApiBearerAuth()
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @NotPhi('clinic policies (cancellation window, reminders)')
  @Get('policies')
  policies() {
    return this.settings.policies();
  }
}
