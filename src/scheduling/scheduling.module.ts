import { Module } from '@nestjs/common';
import {
  AppointmentsController,
  CatalogController,
  MyAppointmentsController,
  PatientAppointmentsController,
  WaitlistController,
} from './scheduling.controller';
import { SchedulingService } from './scheduling.service';

@Module({
  controllers: [
    CatalogController,
    AppointmentsController,
    MyAppointmentsController,
    PatientAppointmentsController,
    WaitlistController,
  ],
  providers: [SchedulingService],
  exports: [SchedulingService],
})
export class SchedulingModule {}
