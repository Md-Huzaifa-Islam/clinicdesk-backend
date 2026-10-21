import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { CryptoService } from './crypto.service';
import { AwsKmsKeyProvider, KeyProvider, LocalKeyProvider } from './key-provider';

export function createKeyProvider(env: Env): KeyProvider {
  return env.KEY_PROVIDER === 'kms'
    ? new AwsKmsKeyProvider(env.KMS_KEY_ID!)
    : new LocalKeyProvider(env.MASTER_KEY!);
}

@Global()
@Module({
  providers: [
    { provide: KeyProvider, inject: [ENV], useFactory: createKeyProvider },
    CryptoService,
  ],
  exports: [CryptoService, KeyProvider],
})
export class CryptoModule {}
