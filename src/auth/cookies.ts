import type { Response } from 'express';
import type { Env } from '../config/env';

export const REFRESH_COOKIE = 'cd_refresh';
/**
 * Double-submit CSRF token. Readable by the web app, which echoes it in `x-csrf-token` on
 * the cookie-authenticated endpoints (refresh, logout). It also tells the web app that a
 * session may exist, so signed-out visitors don't fire a guaranteed-401 refresh.
 */
export const CSRF_COOKIE = 'cd_csrf';
export const CSRF_HEADER = 'x-csrf-token';
// The refresh token is only ever sent to the auth endpoints.
const REFRESH_PATH = '/api/v1/auth';

export function setSessionCookies(
  res: Response,
  env: Env,
  refreshToken: string,
  csrfToken: string,
  expires: Date,
) {
  res.cookie(REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'strict',
    path: REFRESH_PATH,
    expires,
  });
  res.cookie(CSRF_COOKIE, csrfToken, {
    httpOnly: false,
    secure: env.COOKIE_SECURE,
    sameSite: 'strict',
    path: '/',
    expires,
  });
}

export function clearSessionCookies(res: Response, env: Env) {
  res.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'strict',
    path: REFRESH_PATH,
  });
  res.clearCookie(CSRF_COOKIE, {
    httpOnly: false,
    secure: env.COOKIE_SECURE,
    sameSite: 'strict',
    path: '/',
  });
}
