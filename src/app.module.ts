import { Module, RequestMethod } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { ZodValidationPipe } from 'nestjs-zod';
import { AccessModule } from './access/access.module';
import { AdminModule } from './admin/admin.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { HttpExceptionFilter } from './common/http-exception.filter';
import { ConfigModule } from './config/config.module';
import { CryptoModule } from './crypto/crypto.module';
import { DevController } from './dev/dev.controller';
import { HealthController } from './health/health.controller';
import { pinoParams } from './logging';
import { ClinicalModule } from './clinical/clinical.module';
import { DocumentsModule } from './documents/documents.module';
import { IntakeModule } from './intake/intake.module';
import { MessagingModule } from './messaging/messaging.module';
import { NotifyModule } from './notify/notify.module';
import { PatientsModule } from './patients/patients.module';
import { PrivacyModule } from './privacy/privacy.module';
import { SchedulingModule } from './scheduling/scheduling.module';
import { PrismaModule } from './prisma/prisma.module';
import { SettingsModule } from './settings/settings.module';
import { StorageModule } from './storage/storage.module';
import { VideoModule } from './video/video.module';

@Module({
  imports: [
    ConfigModule,
    LoggerModule.forRoot({
      forRoutes: [{ path: '{*path}', method: RequestMethod.ALL }],
      ...pinoParams('clinicdesk-api'),
    }),
    // Generous default; auth routes override it with a strict per-IP limit.
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 600 }]),
    PrismaModule,
    CryptoModule,
    SettingsModule,
    AuditModule,
    NotifyModule,
    StorageModule,
    AccessModule,
    AuthModule,
    PatientsModule,
    SchedulingModule,
    DocumentsModule,
    IntakeModule,
    MessagingModule,
    ClinicalModule,
    VideoModule,
    PrivacyModule,
    AdminModule,
  ],
  controllers: [HealthController, DevController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
export class AppModule {}
