import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { writeFileSync } from 'node:fs';
import { Logger } from 'nestjs-pino';
import { AutomationsService } from './automations/automations.service';
import { env } from './config/env';
import { WorkerModule } from './worker.module';

/** Runs the automations every WORKER_INTERVAL_SECONDS; the heartbeat file feeds the healthcheck. */
async function main() {
  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  const logger = app.get(Logger);
  const automations = app.get(AutomationsService);
  let stopping = false;
  process.once('SIGTERM', () => (stopping = true));
  process.once('SIGINT', () => (stopping = true));
  logger.log(`Worker started; running automations every ${env().WORKER_INTERVAL_SECONDS}s`);
  while (!stopping) {
    try {
      await automations.runLogged();
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Automation run failed',
      );
    }
    writeFileSync('/tmp/worker-alive', new Date().toISOString());
    for (let waited = 0; waited < env().WORKER_INTERVAL_SECONDS && !stopping; waited++) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await app.close();
}

void main();
