import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { NotPhi, Public } from '../common/decorators';
import { ENV, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';

@ApiTags('health')
@SkipThrottle()
@Public()
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Liveness: the process is up. */
  @NotPhi('liveness probe')
  @Get()
  live() {
    return { status: 'ok', uptime: Math.round(process.uptime()) };
  }

  /** Readiness: the database and object storage answer. */
  @NotPhi('readiness probe')
  @Get('ready')
  async ready() {
    const [database, storage] = await Promise.all([
      this.prisma.$queryRaw`SELECT 1`.then(() => 'up').catch(() => 'down'),
      this.storage
        .ping()
        .then(() => 'up')
        .catch(() => 'down'),
    ]);
    const status = database === 'up' && storage === 'up' ? 'ok' : 'degraded';
    // Public endpoint: in production, report reachability only, not how the server is configured.
    const body =
      this.env.appMode === 'production'
        ? { status, database, storage }
        : {
            status,
            database,
            storage,
            providers: {
              notify: this.env.notifyProvider,
              sms: this.env.smsProvider,
              video: this.env.videoProvider,
              scanner: this.env.SCANNER,
              keys: this.env.KEY_PROVIDER,
            },
            devKeys: this.env.usingDevKeys,
          };
    if (body.status !== 'ok') throw new ServiceUnavailableException(body);
    return body;
  }
}
