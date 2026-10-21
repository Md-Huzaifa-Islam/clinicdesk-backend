import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailTransport, SmsTransport } from './notify.provider';
import { NotifyService } from './notify.service';
import {
  MockEmailTransport,
  MockSmsTransport,
  SmtpEmailTransport,
  TwilioSmsTransport,
} from './transports';

@Global()
@Module({
  providers: [
    {
      provide: EmailTransport,
      inject: [ENV, PrismaService, CryptoService],
      useFactory: (env: Env, prisma: PrismaService, crypto: CryptoService) =>
        env.notifyProvider === 'smtp'
          ? new SmtpEmailTransport(env)
          : new MockEmailTransport(prisma, crypto),
    },
    {
      provide: SmsTransport,
      inject: [ENV, PrismaService, CryptoService],
      useFactory: (env: Env, prisma: PrismaService, crypto: CryptoService) =>
        env.smsProvider === 'twilio'
          ? new TwilioSmsTransport(env)
          : new MockSmsTransport(prisma, crypto),
    },
    NotifyService,
  ],
  exports: [NotifyService],
})
export class NotifyModule {}
