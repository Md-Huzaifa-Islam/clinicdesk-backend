import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { VideoController } from './video.controller';
import { DailyVideoProvider, MockVideoProvider, VideoProvider } from './video.provider';
import { VideoService } from './video.service';

@Module({
  controllers: [VideoController],
  providers: [
    VideoService,
    {
      provide: VideoProvider,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.videoProvider === 'daily'
          ? new DailyVideoProvider(env)
          : new MockVideoProvider(env.APP_URL),
    },
  ],
})
export class VideoModule {}
