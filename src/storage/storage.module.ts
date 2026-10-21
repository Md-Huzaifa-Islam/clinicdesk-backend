import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { ClamavScanner, MockScanner, Scanner } from './scanner';
import { StorageService } from './storage.service';

@Global()
@Module({
  providers: [
    StorageService,
    {
      provide: Scanner,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.SCANNER === 'clamav'
          ? new ClamavScanner(env.CLAMAV_HOST, env.CLAMAV_PORT)
          : new MockScanner(),
    },
  ],
  exports: [StorageService, Scanner],
})
export class StorageModule {}
