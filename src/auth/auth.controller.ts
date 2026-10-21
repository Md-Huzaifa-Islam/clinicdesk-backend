import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AppException } from '../common/app-exception';
import { CurrentUser, NotPhi, Public } from '../common/decorators';
import type { AppRequest, AuthUser } from '../common/request-context';
import { safeEqual } from '../common/tokens';
import { ENV, env, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { ERROR_CODES } from '../shared';
import { AuthGuard } from './auth.guard';
import {
  AuthService,
  isChallenge,
  type LoginResult,
  type RequestMeta,
  type SessionResult,
} from './auth.service';
import {
  clearSessionCookies,
  CSRF_COOKIE,
  CSRF_HEADER,
  REFRESH_COOKIE,
  setSessionCookies,
} from './cookies';
import {
  AcceptInviteDto,
  ForgotPasswordDto,
  LoginDto,
  MfaDisableDto,
  MfaEnableDto,
  MfaSetupDto,
  MfaVerifyDto,
  ResetPasswordDto,
  SignupDto,
  VerifyEmailDto,
} from './dto';

function meta(req: Request): RequestMeta {
  const ua = req.headers['user-agent'];
  return { ip: req.ip ?? null, userAgent: typeof ua === 'string' ? ua : null };
}

/** Per-IP limit for endpoints that take credentials or send email (refresh/session use the normal limit). */
const Strict = () =>
  Throttle({ default: { limit: env().AUTH_RATE_LIMIT_PER_MINUTE, ttl: 60_000 } });

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly guard: AuthGuard,
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Public()
  @NotPhi('creates the account; the response contains no record data')
  @Strict()
  @Post('signup')
  @HttpCode(202)
  @ApiOperation({ summary: 'Patient sign-up. Always answers 202; a verification link is emailed.' })
  async signup(@Body() body: SignupDto) {
    await this.auth.signup(body);
    return { ok: true, message: 'Check your email to confirm your account.' };
  }

  @Public()
  @NotPhi('email verification token only')
  @Strict()
  @Post('verify')
  @HttpCode(200)
  async verify(@Body() body: VerifyEmailDto) {
    await this.auth.verifyEmail(body.token);
    return { ok: true };
  }

  @Public()
  @NotPhi('credentials in, session out')
  @Strict()
  @Post('login')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Password step. Returns a session, or `{ mfa, mfaToken }` when a TOTP step is needed.',
  })
  async login(
    @Body() body: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(res, await this.auth.login(body, meta(req)));
  }

  @Public()
  @NotPhi('TOTP step of login')
  @Strict()
  @Post('mfa/verify')
  @HttpCode(200)
  async mfaVerify(
    @Body() body: MfaVerifyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(res, await this.auth.verifyMfa(body.mfaToken, body.code, meta(req)));
  }

  /** Public so a staff member can enrol mid-login with the mfaToken; otherwise needs a session. */
  @Public()
  @NotPhi('TOTP enrolment')
  @Strict()
  @Post('mfa/setup')
  @HttpCode(200)
  async mfaSetup(@Body() body: MfaSetupDto, @Req() req: AppRequest) {
    if (body.mfaToken) return this.auth.setupMfa({ mfaToken: body.mfaToken });
    const user = await this.authenticate(req);
    return this.auth.setupMfa({ user });
  }

  @Public()
  @NotPhi('TOTP enrolment')
  @Strict()
  @Post('mfa/enable')
  @HttpCode(200)
  async mfaEnable(
    @Body() body: MfaEnableDto,
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (body.mfaToken) {
      return this.respond(
        res,
        (await this.auth.enableMfa(
          { mfaToken: body.mfaToken },
          body.code,
          meta(req),
        )) as SessionResult,
      );
    }
    const user = await this.authenticate(req);
    return this.auth.enableMfa({ user }, body.code, meta(req));
  }

  @ApiBearerAuth()
  @NotPhi('account security setting')
  @Strict()
  @Post('mfa/disable')
  @HttpCode(200)
  async mfaDisable(
    @CurrentUser() user: AuthUser,
    @Body() body: MfaDisableDto,
    @Req() req: Request,
  ) {
    await this.auth.disableMfa(user, body.password, body.code, meta(req));
    return { ok: true };
  }

  @Public()
  @NotPhi('rotates the session cookie')
  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Rotate the refresh cookie (needs the x-csrf-token header) and get a new access token',
  })
  async refresh(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    this.checkCsrf(req);
    try {
      return this.respond(res, await this.auth.refresh(req.cookies?.[REFRESH_COOKIE]));
    } catch (err) {
      clearSessionCookies(res, this.env);
      throw err;
    }
  }

  @Public()
  @NotPhi('ends the session')
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    this.checkCsrf(req);
    await this.auth.logout(req.cookies?.[REFRESH_COOKIE]);
    clearSessionCookies(res, this.env);
  }

  @ApiBearerAuth()
  @NotPhi('session timing only')
  @Post('keepalive')
  @HttpCode(200)
  @ApiOperation({ summary: '"Stay signed in" from the idle warning: counts as activity' })
  async keepalive(@CurrentUser() user: AuthUser) {
    await this.guard.touchActivity(user.sessionId, user.id);
    return this.sessionInfo(user);
  }

  @ApiBearerAuth()
  @NotPhi('session timing only')
  @Get('session')
  @ApiOperation({
    summary: 'Idle timeout state. Send `x-background: 1` so checking does not count as activity.',
  })
  session(@CurrentUser() user: AuthUser) {
    return this.sessionInfo(user);
  }

  @ApiBearerAuth()
  @NotPhi("the caller's own login identity (name, email, role); no demographic or clinical data")
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.publicUser(user.id);
  }

  @Public()
  @NotPhi('sends a reset link; same response for every email')
  @Strict()
  @Post('forgot')
  @HttpCode(202)
  async forgot(@Body() body: ForgotPasswordDto) {
    await this.auth.forgotPassword(body);
    return { ok: true };
  }

  @Public()
  @NotPhi('password reset')
  @Strict()
  @Post('reset')
  @HttpCode(200)
  async reset(@Body() body: ResetPasswordDto) {
    await this.auth.resetPassword(body);
    return { ok: true };
  }

  @Public()
  @NotPhi('staff account creation from an invite')
  @Strict()
  @Post('invite/accept')
  @HttpCode(200)
  async acceptInvite(@Body() body: AcceptInviteDto) {
    return this.auth.acceptInvite(body);
  }

  private async sessionInfo(user: AuthUser) {
    const s = await this.prisma.session.findUniqueOrThrow({ where: { id: user.sessionId } });
    return {
      idleTimeoutSec: s.idleTimeoutSec,
      lastActivityAt: s.lastActivityAt,
      idleExpiresAt: new Date(s.lastActivityAt.getTime() + s.idleTimeoutSec * 1000),
      expiresAt: s.expiresAt,
    };
  }

  /** Bearer authentication for the routes that are public only for the mfaToken path. */
  private async authenticate(req: AppRequest): Promise<AuthUser> {
    await this.guard.authenticate(req);
    if (!req.user) throw AppException.unauthenticated();
    return req.user;
  }

  private checkCsrf(req: AppRequest) {
    const cookie = req.cookies?.[CSRF_COOKIE] as string | undefined;
    const header = req.headers[CSRF_HEADER];
    if (!cookie || typeof header !== 'string' || !safeEqual(cookie, header)) {
      throw AppException.forbidden('Missing or invalid CSRF token', ERROR_CODES.CSRF_FAILED);
    }
  }

  private respond(res: Response, result: LoginResult) {
    if (isChallenge(result)) return result;
    setSessionCookies(
      res,
      this.env,
      result.refreshToken,
      result.csrfToken,
      result.refreshExpiresAt,
    );
    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
      idleTimeoutSec: result.idleTimeoutSec,
      user: result.user,
    };
  }
}
