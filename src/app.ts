import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import { AppModule } from './app.module';
import { AuditContext } from './audit/audit-context';
import { env } from './config/env';

export const API_PREFIX = 'api/v1';

/** Applies middleware, CORS, prefix and docs. Shared by `main.ts` and e2e tests. */
export function configureApp(app: NestExpressApplication): INestApplication {
  const config = env();
  app.useLogger(app.get(Logger));
  app.set('trust proxy', config.TRUST_PROXY ? 1 : false);
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'same-site' },
      // JSON API: nothing to render, so the strictest policy.
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      hsts: { maxAge: 31_536_000, includeSubDomains: true },
      referrerPolicy: { policy: 'no-referrer' },
      frameguard: { action: 'deny' },
    }),
  );
  app.use(cookieParser());
  app.use((req: Request, res: Response, next: NextFunction) => {
    // PHI must never sit in a shared or browser cache.
    res.setHeader('cache-control', 'no-store');
    const ua = req.headers['user-agent'];
    AuditContext.run({ ip: req.ip ?? null, userAgent: typeof ua === 'string' ? ua : null }, next);
  });
  app.enableCors({
    origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
    credentials: true,
    allowedHeaders: [
      'authorization',
      'content-type',
      'x-csrf-token',
      'x-background',
      'x-request-id',
    ],
    exposedHeaders: ['x-request-id'],
  });
  app.setGlobalPrefix(API_PREFIX);

  const docConfig = new DocumentBuilder()
    .setTitle('ClinicDesk API')
    .setDescription(
      'Patient portal and clinic admin API. Authenticate with a Bearer access token. Routes marked PHI are written to the hash-chained audit log on every call.',
    )
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, docConfig);
  SwaggerModule.setup('api/docs', app, cleanupOpenApiDoc(document), {
    jsonDocumentUrl: 'api/docs/json',
  });
  return app;
}

export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  configureApp(app);
  return app;
}
