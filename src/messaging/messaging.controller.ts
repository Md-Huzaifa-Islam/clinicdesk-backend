import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { createZodDto } from 'nestjs-zod';
import { AuditPhi, CurrentUser, Require } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { messageCreateSchema, threadCreateSchema } from '../shared';
import { MessagingService } from './messaging.service';

class ThreadDto extends createZodDto(threadCreateSchema) {}
class MessageDto extends createZodDto(messageCreateSchema) {}
const uuid = new ParseUUIDPipe({ version: '4' });

@ApiTags('messaging')
@ApiBearerAuth()
@Controller('threads')
export class MessagingController {
  constructor(private readonly messaging: MessagingService) {}

  @Require('messages.read')
  @AuditPhi('Thread', 'READ')
  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.messaging.threads(user);
  }

  @Require('messages.write')
  @AuditPhi('Thread', 'CREATE')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() body: ThreadDto) {
    return this.messaging.createThread(user, body);
  }

  @Require('messages.read')
  @AuditPhi('Thread', 'READ')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.messaging.thread(user, id);
  }

  @Require('messages.write')
  @AuditPhi('MessageItem', 'CREATE')
  @Post(':id/messages')
  reply(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() body: MessageDto) {
    return this.messaging.reply(user, id, body);
  }
}
