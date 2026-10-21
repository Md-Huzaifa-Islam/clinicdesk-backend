import { Module } from '@nestjs/common';
import { SchedulingModule } from '../scheduling/scheduling.module';
import { AdminController, SettingsController } from './admin.controller';
import { AdminService } from './admin.service';

@Module({
  imports: [SchedulingModule],
  controllers: [AdminController, SettingsController],
  providers: [AdminService],
})
export class AdminModule {}
