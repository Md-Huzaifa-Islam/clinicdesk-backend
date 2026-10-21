import { Module } from '@nestjs/common';
import { PatientsModule } from '../patients/patients.module';
import { DeletionAdminController, PrivacyController } from './privacy.controller';
import { PrivacyService } from './privacy.service';

@Module({
  imports: [PatientsModule],
  controllers: [PrivacyController, DeletionAdminController],
  providers: [PrivacyService],
})
export class PrivacyModule {}
