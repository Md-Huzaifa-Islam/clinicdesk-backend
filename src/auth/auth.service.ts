import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Role, User } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { AuditService, type AuditInput } from '../audit/audit.service';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { hashToken, randomToken } from '../common/tokens';
import { ENV, type Env } from '../config/env';
import { CryptoService } from '../crypto/crypto.service';
import { DEMO_DOMAIN } from '../dev/dev.controller';
import { NotifyService } from '../notify/notify.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  ERROR_CODES,
  mfaRequired,
  type acceptInviteSchema,
  type forgotPasswordSchema,
  type loginSchema,
  type resetPasswordSchema,
  type signupSchema,
} from '../shared';
import { hashPassword, verifyPassword } from './password';
import { newTotpSecret, totpUri, verifyTotp } from './totp';

const RESET_TTL_MS = 60 * 60 * 1000;
const VERIFY_TTL_MS = 48 * 60 * 60 * 1000;
const MFA_TOKEN_TTL_SECONDS = 300;

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface PublicUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  mfaEnabled: boolean;
  patientId: string | null;
  providerId: string | null;
}

export interface SessionResult {
  accessToken: string;
  expiresIn: number;
  idleTimeoutSec: number;
  refreshToken: string;
  refreshExpiresAt: Date;
  csrfToken: string;
  user: PublicUser;
}

/** Password accepted, but a TOTP step is still needed before a session exists. */
export interface MfaChallenge {
  mfa: 'verify' | 'setup';
  mfaToken: string;
}

export type LoginResult = SessionResult | MfaChallenge;

export function isChallenge(r: LoginResult): r is MfaChallenge {
  return 'mfa' in r;
}

interface MfaTokenPayload {
  sub: string;
  step: 'verify' | 'setup';
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private dummyHash?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly crypto: CryptoService,
    private readonly notify: NotifyService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // ---------- signup & verification ----------

  /** Patient self sign-up. Same response whether or not the email is taken (no enumeration). */
  async signup(input: z.infer<typeof signupSchema>) {
    const emailIdx = this.crypto.blindIndex('email', input.email);
    const existing = await this.prisma.user.findUnique({ where: { emailBlindIdx: emailIdx } });
    if (existing) {
      await this.notify.toEmail(input.email, 'accountExists', `${this.env.APP_URL}/login`);
      return;
    }
    const userId = randomUUID();
    const patientId = randomUUID();
    const passwordHash = await hashPassword(input.password);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.create({
        data: {
          id: userId,
          emailBlindIdx: emailIdx,
          emailEnc: this.crypto.encrypt('User', 'email', userId, input.email),
          name: `${input.firstName} ${input.lastName}`,
          passwordHash,
          role: 'PATIENT',
        },
      });
      await tx.patient.create({
        data: {
          id: patientId,
          userId,
          firstName: input.firstName,
          lastName: input.lastName,
          dobEnc: this.crypto.encrypt('Patient', 'dob', patientId, input.dob),
          dobBlindIdx: this.crypto.blindIndex('dob', input.dob),
          phoneEnc: this.crypto.encryptOptional('Patient', 'phone', patientId, input.phone),
          phoneBlindIdx: input.phone ? this.crypto.blindIndex('phone', input.phone) : null,
        },
      });
      await this.audit.append(
        [
          {
            actorId: userId,
            actorRole: 'PATIENT',
            actorName: `${input.firstName} ${input.lastName}`,
            patientId,
            resource: 'Patient',
            resourceId: patientId,
            action: 'CREATE',
            fields: ['name', 'dob', 'email', 'phone'],
          },
        ],
        tx,
      );
    });
    await this.sendVerification(userId, input.email);
  }

  private async sendVerification(userId: string, email: string) {
    const token = randomToken();
    await this.prisma.emailVerificationToken.create({
      data: {
        userId,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + VERIFY_TTL_MS),
      },
    });
    await this.notify.toEmail(
      email,
      'verifyEmail',
      `${this.env.APP_URL}/verify?token=${encodeURIComponent(token)}`,
    );
  }

  async verifyEmail(token: string) {
    const record = await this.prisma.emailVerificationToken.findUnique({
      where: { tokenHash: hashToken(token) },
    });
    if (!record || record.usedAt || record.expiresAt <= new Date())
      throw AppException.tokenInvalid();
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.emailVerificationToken.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (count === 0) throw AppException.tokenInvalid();
      await tx.user.update({ where: { id: record.userId }, data: { emailVerifiedAt: new Date() } });
    });
  }

  // ---------- login & MFA ----------

  async login(input: z.infer<typeof loginSchema>, meta: RequestMeta): Promise<LoginResult> {
    const user = await this.prisma.user.findUnique({
      where: { emailBlindIdx: this.crypto.blindIndex('email', input.email) },
    });
    if (!user || user.deletedAt || user.deactivatedAt) {
      // Same work as a real check, so timing doesn't reveal which emails have accounts.
      await verifyPassword(await this.getDummyHash(), input.password);
      await this.auditLogin(null, meta, 'DENIED', 'unknown or inactive account');
      throw AppException.unauthenticated('Invalid email or password');
    }
    await this.refuseIfLocked(user, meta);
    if (!(await verifyPassword(user.passwordHash, input.password))) {
      await this.registerFailure(user, meta, 'wrong password');
      throw AppException.unauthenticated('Invalid email or password');
    }
    if (user.role === 'PATIENT' && !user.emailVerifiedAt) {
      throw AppException.forbidden(
        'Confirm your email address first. We sent you a link.',
        ERROR_CODES.EMAIL_NOT_VERIFIED,
      );
    }
    if (user.mfaEnabled) return { mfa: 'verify', mfaToken: this.signMfaToken(user.id, 'verify') };
    if (mfaRequired(user.role))
      return { mfa: 'setup', mfaToken: this.signMfaToken(user.id, 'setup') };
    return this.startSession(user, meta);
  }

  async verifyMfa(mfaToken: string, code: string, meta: RequestMeta): Promise<SessionResult> {
    const user = await this.userFromMfaToken(mfaToken, 'verify');
    await this.refuseIfLocked(user, meta);
    const secret = await this.crypto.decrypt('User', 'mfaSecret', user.id, user.mfaSecretEnc!);
    const step = verifyTotp(secret, code, user.mfaLastStep);
    if (step === null) {
      await this.registerFailure(user, meta, 'wrong MFA code');
      throw AppException.unauthenticated(
        'That code is not valid. Check your authenticator app.',
        ERROR_CODES.MFA_INVALID,
      );
    }
    // Conditional update: a code (step) can be used once, even by two concurrent requests.
    const { count } = await this.prisma.user.updateMany({
      where: { id: user.id, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: step } }] },
      data: { mfaLastStep: step },
    });
    if (count === 0)
      throw AppException.unauthenticated(
        'That code was already used. Wait for the next one.',
        ERROR_CODES.MFA_INVALID,
      );
    return this.startSession(user, meta);
  }

  /** Starts TOTP enrolment: during login (mfaToken, step=setup) or from a signed-in account. */
  async setupMfa(target: { mfaToken?: string; user?: AuthUser }) {
    const user = target.mfaToken
      ? await this.userFromMfaToken(target.mfaToken, 'setup')
      : await this.prisma.user.findUniqueOrThrow({ where: { id: target.user!.id } });
    if (user.mfaEnabled) throw AppException.conflict('Two-factor authentication is already on');
    const secret = newTotpSecret();
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        mfaSecretEnc: this.crypto.encrypt('User', 'mfaSecret', user.id, secret),
        mfaLastStep: null,
      },
    });
    const email = await this.crypto.decrypt('User', 'email', user.id, user.emailEnc);
    return { secret, otpauthUrl: totpUri(secret, email) };
  }

  async enableMfa(
    target: { mfaToken?: string; user?: AuthUser },
    code: string,
    meta: RequestMeta,
  ): Promise<SessionResult | { ok: true }> {
    const user = target.mfaToken
      ? await this.userFromMfaToken(target.mfaToken, 'setup')
      : await this.prisma.user.findUniqueOrThrow({ where: { id: target.user!.id } });
    if (user.mfaEnabled) throw AppException.conflict('Two-factor authentication is already on');
    if (!user.mfaSecretEnc) throw AppException.badRequest('Start the setup first');
    const secret = await this.crypto.decrypt('User', 'mfaSecret', user.id, user.mfaSecretEnc);
    const step = verifyTotp(secret, code);
    if (step === null) {
      await this.registerFailure(user, meta, 'wrong MFA code during setup');
      throw AppException.unauthenticated(
        'That code is not valid. Check the time on your phone.',
        ERROR_CODES.MFA_INVALID,
      );
    }
    const enabled = await this.prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: true, mfaLastStep: step },
    });
    await this.audit.append([
      {
        actorId: user.id,
        actorRole: user.role,
        actorName: user.name,
        resource: 'User',
        resourceId: user.id,
        action: 'UPDATE',
        fields: ['mfaEnabled'],
        ...meta,
      },
    ]);
    return target.mfaToken ? this.startSession(enabled, meta) : { ok: true };
  }

  /** Patients may turn MFA off again (password + current code). Staff can't. */
  async disableMfa(actor: AuthUser, password: string, code: string, meta: RequestMeta) {
    if (mfaRequired(actor.role))
      throw AppException.forbidden('Two-factor authentication is mandatory for staff');
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.id } });
    if (!user.mfaEnabled || !user.mfaSecretEnc)
      throw AppException.badRequest('Two-factor authentication is not on');
    const secret = await this.crypto.decrypt('User', 'mfaSecret', user.id, user.mfaSecretEnc);
    if (
      !(await verifyPassword(user.passwordHash, password)) ||
      verifyTotp(secret, code, user.mfaLastStep) === null
    ) {
      await this.registerFailure(user, meta, 'wrong password or code when disabling MFA');
      throw AppException.unauthenticated('Password or code is not valid', ERROR_CODES.MFA_INVALID);
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: false, mfaSecretEnc: null, mfaLastStep: null },
    });
    await this.audit.append([
      {
        actorId: user.id,
        actorRole: user.role,
        actorName: user.name,
        resource: 'User',
        resourceId: user.id,
        action: 'UPDATE',
        fields: ['mfaEnabled'],
        ...meta,
      },
    ]);
  }

  private signMfaToken(userId: string, step: 'verify' | 'setup') {
    return this.jwt.sign({ sub: userId, step } satisfies MfaTokenPayload, {
      audience: 'mfa',
      expiresIn: MFA_TOKEN_TTL_SECONDS,
    });
  }

  private async userFromMfaToken(token: string, step: 'verify' | 'setup'): Promise<User> {
    let payload: MfaTokenPayload;
    try {
      payload = this.jwt.verify<MfaTokenPayload>(token, { audience: 'mfa' });
    } catch {
      throw AppException.unauthenticated('Your sign-in expired. Enter your password again.');
    }
    if (payload.step !== step) throw AppException.unauthenticated('Unexpected sign-in step');
    const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || user.deletedAt || user.deactivatedAt) throw AppException.unauthenticated();
    if (step === 'verify' && (!user.mfaEnabled || !user.mfaSecretEnc))
      throw AppException.unauthenticated('Unexpected sign-in step');
    return user;
  }

  /** Attempts on a locked account are refused without checking the password, and audited. */
  private async refuseIfLocked(user: User, meta: RequestMeta) {
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.auditLogin(user, meta, 'DENIED', 'attempt while locked');
      this.assertNotLocked(user);
    }
  }

  private assertNotLocked(user: User) {
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const minutes = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60_000);
      throw new AppException(
        ERROR_CODES.LOCKED,
        `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'} or reset your password.`,
        HttpStatus.LOCKED,
      );
    }
  }

  /** Counts a failure atomically; the Nth consecutive one locks the account. */
  private async registerFailure(user: User, meta: RequestMeta, reason: string) {
    const threshold = this.env.LOCKOUT_THRESHOLD;
    const rows = await this.prisma.$queryRaw<
      { locked_until: Date | null; failed_logins: number }[]
    >`
      UPDATE users SET
        failed_logins = CASE WHEN failed_logins + 1 >= ${threshold}::int THEN 0 ELSE failed_logins + 1 END,
        locked_until = CASE WHEN failed_logins + 1 >= ${threshold}::int
          THEN now() + make_interval(mins => ${this.env.LOCKOUT_MINUTES}::int) ELSE locked_until END
      WHERE id = ${user.id}::uuid
      RETURNING locked_until, failed_logins`;
    const lockedNow =
      rows[0]?.locked_until && rows[0].locked_until > new Date() && rows[0].failed_logins === 0;
    await this.auditLogin(user, meta, 'DENIED', lockedNow ? `${reason}; account locked` : reason);
    if (lockedNow) {
      this.logger.warn({ userId: user.id }, 'Account locked after repeated failures');
      this.assertNotLocked({ ...user, lockedUntil: rows[0].locked_until });
    }
  }

  private async auditLogin(
    user: User | null,
    meta: RequestMeta,
    outcome: 'ALLOWED' | 'DENIED',
    reason: string | null,
  ) {
    const event: AuditInput = {
      actorId: user?.id ?? null,
      actorRole: user?.role ?? null,
      actorName: user?.name ?? null,
      resource: 'Session',
      action: 'LOGIN',
      outcome,
      reason,
      ...meta,
    };
    await this.audit.append([event]);
  }

  // ---------- sessions ----------

  idleTimeoutFor(role: Role): number {
    return (
      60 *
      (role === 'PATIENT'
        ? this.env.PATIENT_IDLE_TIMEOUT_MINUTES
        : this.env.STAFF_IDLE_TIMEOUT_MINUTES)
    );
  }

  /** Issues a session once every check (password, MFA) has passed. */
  async startSession(user: User, meta: RequestMeta): Promise<SessionResult> {
    const sessionId = randomUUID();
    const refreshToken = randomToken();
    const now = new Date();
    const refreshExpiresAt = new Date(now.getTime() + this.env.REFRESH_TOKEN_TTL_HOURS * 3_600_000);
    const idleTimeoutSec = this.idleTimeoutFor(user.role);
    await this.prisma.$transaction([
      this.prisma.session.create({
        data: {
          id: sessionId,
          userId: user.id,
          idleTimeoutSec,
          lastActivityAt: now,
          expiresAt: refreshExpiresAt,
          ip: meta.ip,
          userAgent: meta.userAgent?.slice(0, 300) ?? null,
        },
      }),
      this.prisma.refreshToken.create({
        data: {
          id: randomUUID(),
          sessionId,
          tokenHash: hashToken(refreshToken),
          expiresAt: refreshExpiresAt,
        },
      }),
      this.prisma.user.update({
        where: { id: user.id },
        data: { failedLogins: 0, lockedUntil: null, lastActiveAt: now },
      }),
    ]);
    await this.auditLogin(user, meta, 'ALLOWED', null);
    return {
      ...this.signAccess(user, sessionId),
      idleTimeoutSec,
      refreshToken,
      refreshExpiresAt,
      csrfToken: randomToken(24),
      user: await this.publicUser(user.id),
    };
  }

  private signAccess(user: Pick<User, 'id' | 'role'>, sessionId: string) {
    const expiresIn = this.env.JWT_ACCESS_TTL_SECONDS;
    return {
      accessToken: this.jwt.sign(
        { sub: user.id, sid: sessionId, role: user.role },
        { audience: 'access', expiresIn },
      ),
      expiresIn,
    };
  }

  /**
   * Rotates the refresh token. Single use: a token that was already rotated means theft or
   * replay, so the whole session is revoked. Refreshing does NOT count as activity, so an
   * idle tab can't keep itself alive by refreshing.
   */
  async refresh(presented: string | undefined): Promise<SessionResult> {
    if (!presented) throw AppException.unauthenticated('No session');
    const token = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: hashToken(presented) },
      include: { session: { include: { user: true } } },
    });
    if (!token) throw AppException.unauthenticated('No session');
    const { session } = token;
    const user = session.user;
    if (token.revokedAt) {
      await this.revokeSession(session.id, 'refresh token reuse');
      this.logger.warn(
        { userId: user.id, sessionId: session.id },
        'Refresh token reuse detected; session revoked',
      );
      throw AppException.unauthenticated('Session expired, please sign in again');
    }
    if (
      session.revokedAt ||
      token.expiresAt <= new Date() ||
      user.deletedAt ||
      user.deactivatedAt
    ) {
      throw AppException.unauthenticated('Session expired, please sign in again');
    }
    if (Date.now() - session.lastActivityAt.getTime() > session.idleTimeoutSec * 1000) {
      await this.revokeSession(session.id, 'idle timeout');
      throw AppException.unauthenticated(
        'You were signed out after a period of inactivity',
        ERROR_CODES.SESSION_IDLE,
      );
    }

    const next = randomToken();
    const nextId = randomUUID();
    const rotated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.refreshToken.updateMany({
        where: { id: token.id, revokedAt: null },
        data: { revokedAt: new Date(), replacedById: nextId },
      });
      if (count === 0) return false;
      await tx.refreshToken.create({
        data: {
          id: nextId,
          sessionId: session.id,
          tokenHash: hashToken(next),
          expiresAt: token.expiresAt,
        },
      });
      return true;
    });
    if (!rotated) {
      await this.revokeSession(session.id, 'concurrent refresh token reuse');
      throw AppException.unauthenticated('Session expired, please sign in again');
    }
    return {
      ...this.signAccess(user, session.id),
      idleTimeoutSec: session.idleTimeoutSec,
      refreshToken: next,
      refreshExpiresAt: token.expiresAt,
      csrfToken: randomToken(24),
      user: await this.publicUser(user.id),
    };
  }

  async logout(presented: string | undefined) {
    if (!presented) return;
    const token = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: hashToken(presented) },
    });
    if (token) await this.revokeSession(token.sessionId, 'logout');
  }

  async revokeSession(sessionId: string, reason: string) {
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokeReason: reason },
    });
  }

  async revokeAllSessions(userId: string, reason: string) {
    await this.prisma.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date(), revokeReason: reason },
    });
  }

  async publicUser(userId: string): Promise<PublicUser> {
    const u = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { patient: { select: { id: true } }, provider: { select: { id: true } } },
    });
    return {
      id: u.id,
      name: u.name,
      email: await this.crypto.decrypt('User', 'email', u.id, u.emailEnc),
      role: u.role,
      mfaEnabled: u.mfaEnabled,
      patientId: u.patient?.id ?? null,
      providerId: u.provider?.id ?? null,
    };
  }

  // ---------- password reset & invites ----------

  async forgotPassword(input: z.infer<typeof forgotPasswordSchema>) {
    const user = await this.prisma.user.findUnique({
      where: { emailBlindIdx: this.crypto.blindIndex('email', input.email) },
    });
    if (!user || user.deletedAt || user.deactivatedAt) return; // same response either way
    // With dev tools on, the outbox is public: a reset link for a shared demo account would let
    // any visitor take it over. Seeded accounts keep their published password instead.
    if (this.env.devToolsEnabled && input.email.toLowerCase().endsWith(DEMO_DOMAIN)) return;
    const token = randomToken();
    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + RESET_TTL_MS),
      },
    });
    await this.notify.toEmail(
      input.email,
      'resetPassword',
      `${this.env.APP_URL}/reset?token=${encodeURIComponent(token)}`,
    );
  }

  async resetPassword(input: z.infer<typeof resetPasswordSchema>) {
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashToken(input.token) },
    });
    if (!record || record.usedAt || record.expiresAt <= new Date())
      throw AppException.tokenInvalid();
    const passwordHash = await hashPassword(input.password);
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (count === 0) throw AppException.tokenInvalid();
      // A reset unlocks the account and signs out every session.
      await tx.user.update({
        where: { id: record.userId },
        data: { passwordHash, failedLogins: 0, lockedUntil: null },
      });
      await tx.session.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date(), revokeReason: 'password reset' },
      });
    });
  }

  async acceptInvite(input: z.infer<typeof acceptInviteSchema>) {
    const invite = await this.prisma.staffInvite.findUnique({
      where: { tokenHash: hashToken(input.token) },
    });
    if (!invite || invite.acceptedAt || invite.expiresAt <= new Date())
      throw AppException.tokenInvalid();
    const taken = await this.prisma.user.findUnique({
      where: { emailBlindIdx: invite.emailBlindIdx },
    });
    if (taken) throw AppException.conflict('An account with this email already exists');
    const email = await this.crypto.decrypt('StaffInvite', 'email', invite.id, invite.emailEnc);
    const userId = randomUUID();
    const passwordHash = await hashPassword(input.password);
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.staffInvite.updateMany({
        where: { id: invite.id, acceptedAt: null },
        data: { acceptedAt: new Date() },
      });
      if (count === 0) throw AppException.tokenInvalid();
      await tx.user.create({
        data: {
          id: userId,
          emailBlindIdx: invite.emailBlindIdx,
          emailEnc: this.crypto.encrypt('User', 'email', userId, email),
          name: invite.name,
          passwordHash,
          role: invite.role,
          emailVerifiedAt: new Date(),
        },
      });
      if (invite.role === 'PROVIDER') {
        await tx.provider.create({
          data: {
            id: randomUUID(),
            userId,
            displayName: invite.name,
            specialty: invite.specialty ?? 'Family Medicine',
          },
        });
      }
      await this.audit.append(
        [
          {
            actorId: userId,
            actorRole: invite.role,
            actorName: invite.name,
            resource: 'User',
            resourceId: userId,
            action: 'CREATE',
            reason: 'invite accepted',
          },
        ],
        tx,
      );
    });
    return { email };
  }

  private getDummyHash() {
    this.dummyHash ??= hashPassword(randomToken());
    return this.dummyHash;
  }
}
