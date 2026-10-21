import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Role } from '@prisma/client';
import { AuditContext } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import { IS_PUBLIC } from '../common/metadata';
import type { AppRequest } from '../common/request-context';
import { PrismaService } from '../prisma/prisma.service';
import { ERROR_CODES } from '../shared';

interface AccessPayload {
  sub: string;
  sid: string;
  role: Role;
}

/** Activity is written at most this often (the idle timeout is enforced to ±30 s). */
const ACTIVITY_WRITE_INTERVAL_MS = 30_000;
/** Polling requests send this so they don't keep an idle session alive. */
export const BACKGROUND_HEADER = 'x-background';

/**
 * Global guard: a valid access token AND a live session row. The session check makes logout,
 * idle timeout and admin deactivation take effect immediately, not when the JWT expires.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    await this.authenticate(context.switchToHttp().getRequest<AppRequest>());
    return true;
  }

  /** Verifies the Bearer token and session, and sets `req.user`. */
  async authenticate(req: AppRequest): Promise<void> {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw AppException.unauthenticated();
    let payload: AccessPayload;
    try {
      payload = this.jwt.verify<AccessPayload>(header.slice(7), { audience: 'access' });
    } catch {
      throw AppException.unauthenticated('Access token is invalid or expired');
    }

    const session = await this.prisma.session.findUnique({
      where: { id: payload.sid },
      include: {
        user: {
          include: { patient: { select: { id: true } }, provider: { select: { id: true } } },
        },
      },
    });
    if (
      !session ||
      session.userId !== payload.sub ||
      session.revokedAt ||
      session.expiresAt <= new Date()
    ) {
      throw AppException.unauthenticated('Session expired, please sign in again');
    }
    const user = session.user;
    if (user.deletedAt || user.deactivatedAt)
      throw AppException.unauthenticated('This account is no longer active');

    const now = Date.now();
    const idleMs = now - session.lastActivityAt.getTime();
    if (idleMs > session.idleTimeoutSec * 1000) {
      await this.prisma.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: new Date(), revokeReason: 'idle timeout' },
      });
      throw AppException.unauthenticated(
        'You were signed out after a period of inactivity',
        ERROR_CODES.SESSION_IDLE,
      );
    }
    if (req.headers[BACKGROUND_HEADER] !== '1' && idleMs > ACTIVITY_WRITE_INTERVAL_MS) {
      await this.touchActivity(session.id, user.id);
    }

    req.user = {
      id: user.id,
      role: user.role,
      name: user.name,
      sessionId: session.id,
      patientId: user.patient?.id,
      providerId: user.provider?.id,
    };
    AuditContext.setActor(req.user);
  }

  async touchActivity(sessionId: string, userId: string) {
    const at = new Date();
    await this.prisma.$transaction([
      this.prisma.session.update({ where: { id: sessionId }, data: { lastActivityAt: at } }),
      this.prisma.user.update({ where: { id: userId }, data: { lastActiveAt: at } }),
    ]);
  }
}
