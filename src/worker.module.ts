import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { AuditModule } from './audit/audit.module';
import { AutomationsModule } from './automations/automations.module';
import { ConfigModule } from './config/config.module';
import { CryptoModule } from './crypto/crypto.module';
import { pinoParams } from './logging';
import { NotifyModule } from './notify/notify.module';
import { PrismaModule } from './prisma/prisma.module';
import { SettingsModule } from './settings/settings.module';

/** The automations process: no HTTP server, same providers as the API. */
@Module({
  imports: [
    ConfigModule,
    LoggerModule.forRoot(pinoParams('clinicdesk-worker')),
    PrismaModule,
    CryptoModule,
    SettingsModule,
    AuditModule,
    NotifyModule,
    AutomationsModule,
  ],
})
export class WorkerModule {}
