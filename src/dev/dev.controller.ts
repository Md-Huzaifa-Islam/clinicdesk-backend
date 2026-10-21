import { Controller, Get, Inject, NotFoundException, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { totpNow } from '../auth/totp';
import { NotPhi, Public } from '../common/decorators';
import { ENV, type Env } from '../config/env';
import { CryptoService } from '../crypto/crypto.service';
import { PrismaService } from '../prisma/prisma.service';
import { emailSchema } from '../shared';

/** Seeded staff share this dev-only TOTP secret (README). Never used for real accounts. */
export const DEMO_TOTP_SECRET = 'JBSWY3DPEHPK3PXPCLINICDESKDEMO22';
export const DEMO_DOMAIN = '@clinicdesk.dev';

/** Dev tools: the mock notification outbox and the demo TOTP helper. Off unless ENABLE_DEV_TOOLS. */
@ApiTags('dev')
@SkipThrottle()
@Public()
@Controller('dev')
export class DevController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @NotPhi('dev outbox: notification bodies are PHI-free templates')
  @Get('outbox')
  async outbox(@Query('to') to?: string) {
    this.assertEnabled();
    const rows = await this.prisma.outboxMessage.findMany({
      where: to
        ? { toBlindIdx: this.crypto.blindIndex(to.includes('@') ? 'email' : 'phone', to) }
        : undefined,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        channel: r.channel,
        to: await this.crypto.decrypt('OutboxMessage', 'to', r.id, r.toEnc),
        kind: r.kind,
        subject: r.subject,
        body: r.body,
        link: r.link,
        createdAt: r.createdAt,
      })),
    );
  }

  /** Current code for a seeded demo account, so the dev login page can show it. */
  @NotPhi('demo TOTP helper for seeded accounts')
  @Get('totp')
  totp(@Query('email') email: string) {
    this.assertEnabled();
    const parsed = emailSchema.safeParse(email);
    if (!parsed.success || !parsed.data.endsWith(DEMO_DOMAIN))
      throw new NotFoundException('Only seeded demo accounts');
    const now = Math.floor(Date.now() / 1000);
    return { code: totpNow(DEMO_TOTP_SECRET), validForSeconds: 30 - (now % 30) };
  }

  private assertEnabled() {
    if (!this.env.devToolsEnabled) throw new NotFoundException();
  }
}
