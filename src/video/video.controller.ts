import { Controller, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuditPhi, CurrentUser, Require } from '../common/decorators';
import type { AuthUser } from '../common/request-context';
import { VideoService } from './video.service';

const uuid = new ParseUUIDPipe({ version: '4' });

@ApiTags('telehealth')
@ApiBearerAuth()
@Controller('appointments/:id')
export class VideoController {
  constructor(private readonly video: VideoService) {}

  @Require('appointments.read')
  @AuditPhi('VideoVisit', 'READ')
  @Post('video-room')
  @HttpCode(200)
  @ApiOperation({ summary: 'Join the telehealth room (opens 10 minutes before the start)' })
  join(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.video.join(user, id);
  }

  @Require('appointments.read')
  @AuditPhi('VideoVisit', 'READ')
  @Post('video-presence')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Waiting-room heartbeat; send x-background: 1. Join is audited, heartbeats are not.',
  })
  presence(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.video.ping(user, id);
  }
}
