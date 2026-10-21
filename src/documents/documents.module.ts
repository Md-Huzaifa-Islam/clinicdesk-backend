import { Module } from '@nestjs/common';
import {
  DocumentsController,
  MyDocumentsController,
  PatientDocumentsController,
} from './documents.controller';
import { DocumentsService } from './documents.service';

@Module({
  controllers: [MyDocumentsController, PatientDocumentsController, DocumentsController],
  providers: [DocumentsService],
  exports: [DocumentsService],
})
export class DocumentsModule {}
