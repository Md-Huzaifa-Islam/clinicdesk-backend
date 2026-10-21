import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { IntakeController, IntakeTemplatesController } from './intake.controller';
import { IntakeService } from './intake.service';

@Module({
  imports: [DocumentsModule],
  controllers: [IntakeController, IntakeTemplatesController],
  providers: [IntakeService],
  exports: [IntakeService],
})
export class IntakeModule {}
