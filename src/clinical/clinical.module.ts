import { Module } from '@nestjs/common';
import {
  EncountersController,
  RecallsController,
  SummariesController,
} from './clinical.controller';
import { ClinicalService } from './clinical.service';

@Module({
  controllers: [EncountersController, SummariesController, RecallsController],
  providers: [ClinicalService],
  exports: [ClinicalService],
})
export class ClinicalModule {}
