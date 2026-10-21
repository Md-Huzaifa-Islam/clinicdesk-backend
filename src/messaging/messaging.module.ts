import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { MessagingController } from './messaging.controller';
import { MessagingService } from './messaging.service';

@Module({
  imports: [DocumentsModule],
  controllers: [MessagingController],
  providers: [MessagingService],
})
export class MessagingModule {}
