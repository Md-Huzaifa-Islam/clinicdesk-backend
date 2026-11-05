import request from 'supertest';
import { totpNow } from '../src/auth/totp';
import { closeApp, getApp } from './http';
import { ownerDb, resetDb } from './db';
import { Fixtures, PASSWORD, uniqueEmail } from './fixtures';

const SECRET = 'JBSWY3DPEHPK3PXPTESTSECRET234567';

function cookies(res: request.Response): Record<string, string> {
  const raw = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  return Object.fromEntries(
    raw.map((c) => c.split(';')[0].split('=')).map(([k, ...v]) => [k, v.join('=')]),
  );
}

/** Code for the next 30-second step: the verifier accepts ±1 step, and it's never been used. */
function nextCode(secret: string) {
  return totpNow(secret, Math.floor(Date.now() / 1000) + 30);
}

let f: Fixtures;

beforeAll(async () => {
  await resetDb();
  f = new Fixtures(await getApp());
});
afterAll(closeApp);

const post = (url: string) => request(f.server).post(`/api/v1${url}`);

async function latestLink(email: string, kind: string) {
  const msg = await ownerDb.outboxMessage.findFirst({
    where: { toBlindIdx: f.crypto.blindIndex('email', email), kind },
    orderBy: { createdAt: 'desc' },
  });
  return msg;
}

describe('patient sign-up and email verification', () => {
  it('signs up, must verify, then signs in without MFA', async () => {
    const email = uniqueEmail('signup');
    const body = {
      firstName: 'Nora',
      lastName: 'Quinn',
      email,
      password: 'Sunny-day-42',
      dob: '1990-02-03',
      phone: '555-010-7788',
    };
    await post('/auth/signup').send(body).expect(202);

    const login = await post('/auth/login').send({ email, password: body.password }).expect(403);
    expect(login.body.error.code).toBe('EMAIL_NOT_VERIFIED');

    const msg = await latestLink(email, 'verifyEmail');
    expect(msg?.body).not.toMatch(/Nora|Quinn|1990/);
    const token = new URL(msg!.link!).searchParams.get('token')!;
    await post('/auth/verify').send({ token }).expect(200);
    await post('/auth/verify').send({ token }).expect(400);

    const ok = await post('/auth/login').send({ email, password: body.password }).expect(200);
    expect(ok.body.accessToken).toBeDefined();
    expect(ok.body.idleTimeoutSec).toBe(30 * 60);
    expect(ok.body.user).toMatchObject({ role: 'PATIENT', email, mfaEnabled: false });
    const c = cookies(ok);
    expect(c.cd_refresh).toBeDefined();
    expect(c.cd_csrf).toBeDefined();
    const setCookie = (ok.headers['set-cookie'] as unknown as string[]).join('\n');
    expect(setCookie).toMatch(/cd_refresh=[^;]+; Path=\/api\/v1\/auth;.*HttpOnly; SameSite=Strict/);
  });

  it('answers the same for a taken email and sends an account-exists notice instead', async () => {
    const { user } = await f.patient();
    const email = await f.crypto.decrypt('User', 'email', user!.id, user!.emailEnc);
    const before = await ownerDb.user.count();
    await post('/auth/signup')
      .send({ firstName: 'X', lastName: 'Y', email, password: 'Sunny-day-42', dob: '1990-02-03' })
      .expect(202);
    expect(await ownerDb.user.count()).toBe(before);
    expect((await latestLink(email, 'accountExists'))?.body).toContain('already exists');
  });

  it('enforces the password policy', async () => {
    const base = { firstName: 'A', lastName: 'B', email: uniqueEmail(), dob: '1990-01-01' };
    for (const password of ['short1!', 'NoDigits!!', 'NoSymbol123', 'Password1!']) {
      const res = await post('/auth/signup')
        .send({ ...base, password })
        .expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('MFA', () => {
  it('forces staff without MFA to enrol before any session exists', async () => {
    const email = uniqueEmail('newdoc');
    await f.user('PROVIDER', { email });
    const step1 = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    expect(step1.body).toEqual({ mfa: 'setup', mfaToken: expect.any(String) });
    expect(step1.headers['set-cookie']).toBeUndefined();
    // The MFA token is not an access token.
    await request(f.server)
      .get('/api/v1/auth/me')
      .set('authorization', `Bearer ${step1.body.mfaToken}`)
      .expect(401);

    const setup = await post('/auth/mfa/setup').send({ mfaToken: step1.body.mfaToken }).expect(200);
    expect(setup.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\/ClinicDesk:/);
    await post('/auth/mfa/enable')
      .send({ mfaToken: step1.body.mfaToken, code: '000000' })
      .expect(401);
    const enabled = await post('/auth/mfa/enable')
      .send({ mfaToken: step1.body.mfaToken, code: totpNow(setup.body.secret) })
      .expect(200);
    expect(enabled.body.user).toMatchObject({ role: 'PROVIDER', mfaEnabled: true });

    // Next login asks for a code, not enrolment.
    const again = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    expect(again.body.mfa).toBe('verify');
  });

  it('requires a valid, unused TOTP code for staff with MFA', async () => {
    const email = uniqueEmail('desk');
    await f.user('FRONT_DESK', { email, mfaSecret: SECRET });
    const step1 = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    expect(step1.body.mfa).toBe('verify');

    const bad = await post('/auth/mfa/verify')
      .send({ mfaToken: step1.body.mfaToken, code: '123456' })
      .expect(401);
    expect(bad.body.error.code).toBe('MFA_INVALID');
    const code = totpNow(SECRET);
    const ok = await post('/auth/mfa/verify')
      .send({ mfaToken: step1.body.mfaToken, code })
      .expect(200);
    expect(ok.body.idleTimeoutSec).toBe(15 * 60);

    // The same code can't be replayed, even with a fresh password step.
    const step2 = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    const replay = await post('/auth/mfa/verify')
      .send({ mfaToken: step2.body.mfaToken, code })
      .expect(401);
    expect(replay.body.error.code).toBe('MFA_INVALID');
  });

  it('lets patients opt in and out', async () => {
    const { user } = await f.patient();
    const token = await f.tokenFor(user!);
    const setup = await f.post(token, '/api/v1/auth/mfa/setup').expect(200);
    await f
      .post(token, '/api/v1/auth/mfa/enable', { code: totpNow(setup.body.secret) })
      .expect(200);
    expect((await ownerDb.user.findUniqueOrThrow({ where: { id: user!.id } })).mfaEnabled).toBe(
      true,
    );
    await f
      .post(token, '/api/v1/auth/mfa/disable', {
        password: PASSWORD,
        code: nextCode(setup.body.secret),
      })
      .expect(200);
    expect((await ownerDb.user.findUniqueOrThrow({ where: { id: user!.id } })).mfaEnabled).toBe(
      false,
    );
  });

  it('never lets staff switch MFA off', async () => {
    const doc = await f.user('PROVIDER', { mfaSecret: SECRET });
    const token = await f.tokenFor(doc);
    const res = await f
      .post(token, '/api/v1/auth/mfa/disable', { password: PASSWORD, code: totpNow(SECRET) })
      .expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });
});

describe('lockout', () => {
  it('locks the account after 5 consecutive failures, even for the right password', async () => {
    const email = uniqueEmail('lock');
    const user = await f.user('PATIENT', { email });
    for (let i = 1; i <= 4; i++) {
      await post('/auth/login').send({ email, password: 'wrong-Password1!' }).expect(401);
    }
    const fifth = await post('/auth/login')
      .send({ email, password: 'wrong-Password1!' })
      .expect(423);
    expect(fifth.body.error.code).toBe('LOCKED');
    await post('/auth/login').send({ email, password: PASSWORD }).expect(423);

    const denied = await ownerDb.auditEvent.findMany({
      where: { actorId: user.id, action: 'LOGIN', outcome: 'DENIED' },
    });
    expect(denied.length).toBe(6);
    expect(denied.some((e) => e.reason?.includes('account locked'))).toBe(true);

    // After the lock expires the right password works and the counter starts over.
    await ownerDb.user.update({
      where: { id: user.id },
      data: { lockedUntil: new Date(Date.now() - 1000) },
    });
    await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    expect((await ownerDb.user.findUniqueOrThrow({ where: { id: user.id } })).failedLogins).toBe(0);
  });

  it('counts wrong MFA codes towards the same lockout', async () => {
    const email = uniqueEmail('mfalock');
    await f.user('ADMIN', { email, mfaSecret: SECRET });
    const { body } = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    for (let i = 1; i <= 4; i++)
      await post('/auth/mfa/verify').send({ mfaToken: body.mfaToken, code: '000000' }).expect(401);
    await post('/auth/mfa/verify').send({ mfaToken: body.mfaToken, code: '000000' }).expect(423);
    await post('/auth/mfa/verify')
      .send({ mfaToken: body.mfaToken, code: totpNow(SECRET) })
      .expect(423);
  });

  it('does not reveal whether an email has an account', async () => {
    const res = await post('/auth/login')
      .send({ email: uniqueEmail('nobody'), password: PASSWORD })
      .expect(401);
    expect(res.body.error.message).toBe('Invalid email or password');
  });

  it('is cleared by a password reset, which also ends every session', async () => {
    const email = uniqueEmail('reset');
    const user = await f.user('PATIENT', { email });
    const token = await f.tokenFor(user);
    await ownerDb.user.update({
      where: { id: user.id },
      data: { lockedUntil: new Date(Date.now() + 600_000) },
    });
    await post('/auth/forgot').send({ email }).expect(202);
    const link = (await latestLink(email, 'resetPassword'))!.link!;
    await post('/auth/reset')
      .send({ token: new URL(link).searchParams.get('token'), password: 'New-password-77' })
      .expect(200);
    await f.get(token, '/api/v1/auth/me').expect(401);
    await post('/auth/login').send({ email, password: 'New-password-77' }).expect(200);
  });

  it('sends no reset link for a seeded demo account while the outbox is public', async () => {
    const email = `desk-${Date.now()}@clinicdesk.dev`;
    await f.user('FRONT_DESK', { email, mfaSecret: SECRET });
    await post('/auth/forgot').send({ email }).expect(202);
    expect(await latestLink(email, 'resetPassword')).toBeNull();
  });
});

describe('sessions and idle timeout', () => {
  async function sessionOf(token: string) {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return payload.sid as string;
  }

  it('signs staff out after 15 idle minutes and patients after 30', async () => {
    const desk = await f.user('FRONT_DESK', { mfaSecret: SECRET });
    const patient = (await f.patient()).user!;
    const deskToken = await f.tokenFor(desk);
    const patientToken = await f.tokenFor(patient);
    const ago = (min: number) => new Date(Date.now() - min * 60_000);

    await ownerDb.session.update({
      where: { id: await sessionOf(patientToken) },
      data: { lastActivityAt: ago(20) },
    });
    await f.get(patientToken, '/api/v1/auth/me').expect(200);

    await ownerDb.session.update({
      where: { id: await sessionOf(deskToken) },
      data: { lastActivityAt: ago(16) },
    });
    const res = await f.get(deskToken, '/api/v1/auth/me').expect(401);
    expect(res.body.error.code).toBe('SESSION_IDLE');
    const s = await ownerDb.session.findUniqueOrThrow({
      where: { id: await sessionOf(deskToken) },
    });
    expect(s.revokedAt).not.toBeNull();
    expect(s.revokeReason).toBe('idle timeout');

    await ownerDb.session.update({
      where: { id: await sessionOf(patientToken) },
      data: { lastActivityAt: ago(31) },
    });
    expect((await f.get(patientToken, '/api/v1/auth/me').expect(401)).body.error.code).toBe(
      'SESSION_IDLE',
    );
  });

  it('does not count background polling as activity; keepalive does', async () => {
    const token = await f.tokenFor((await f.patient()).user!);
    const sid = await sessionOf(token);
    const tenMinAgo = new Date(Date.now() - 10 * 60_000);
    await ownerDb.session.update({ where: { id: sid }, data: { lastActivityAt: tenMinAgo } });
    await f.get(token, '/api/v1/auth/session').set('x-background', '1').expect(200);
    expect(
      (await ownerDb.session.findUniqueOrThrow({ where: { id: sid } })).lastActivityAt,
    ).toEqual(tenMinAgo);
    const kept = await f.post(token, '/api/v1/auth/keepalive').expect(200);
    expect(new Date(kept.body.idleExpiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 60_000);
  });

  it('rotates refresh tokens behind a CSRF check and revokes the session on reuse', async () => {
    const email = uniqueEmail('refresh');
    await f.user('PATIENT', { email });
    const login = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    const c = cookies(login);
    const jar = `cd_refresh=${c.cd_refresh}; cd_csrf=${c.cd_csrf}`;

    expect((await post('/auth/refresh').set('cookie', jar).expect(403)).body.error.code).toBe(
      'CSRF_FAILED',
    );
    await post('/auth/refresh')
      .set('cookie', jar)
      .set('x-csrf-token', 'not-the-cookie')
      .expect(403);

    const rotated = await post('/auth/refresh')
      .set('cookie', jar)
      .set('x-csrf-token', c.cd_csrf)
      .expect(200);
    const c2 = cookies(rotated);
    expect(c2.cd_refresh).not.toBe(c.cd_refresh);

    // Replaying the first refresh token kills the whole session.
    await post('/auth/refresh').set('cookie', jar).set('x-csrf-token', c.cd_csrf).expect(401);
    await f.get(rotated.body.accessToken, '/api/v1/auth/me').expect(401);
  });

  it('refuses to refresh an idle session (refreshing is not activity)', async () => {
    const email = uniqueEmail('idlerefresh');
    await f.user('PATIENT', { email });
    const login = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    const c = cookies(login);
    await ownerDb.session.update({
      where: { id: await sessionOf(login.body.accessToken) },
      data: { lastActivityAt: new Date(Date.now() - 31 * 60_000) },
    });
    const res = await post('/auth/refresh')
      .set('cookie', `cd_refresh=${c.cd_refresh}; cd_csrf=${c.cd_csrf}`)
      .set('x-csrf-token', c.cd_csrf)
      .expect(401);
    expect(res.body.error.code).toBe('SESSION_IDLE');
  });

  it('logout ends the session immediately, not when the JWT expires', async () => {
    const email = uniqueEmail('logout');
    await f.user('PATIENT', { email });
    const login = await post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    const c = cookies(login);
    await f.get(login.body.accessToken, '/api/v1/auth/me').expect(200);
    await post('/auth/logout')
      .set('cookie', `cd_refresh=${c.cd_refresh}; cd_csrf=${c.cd_csrf}`)
      .set('x-csrf-token', c.cd_csrf)
      .expect(204);
    await f.get(login.body.accessToken, '/api/v1/auth/me').expect(401);
  });

  it('rejects deactivated accounts at once', async () => {
    const user = await f.user('FRONT_DESK', { mfaSecret: SECRET });
    const token = await f.tokenFor(user);
    await ownerDb.user.update({ where: { id: user.id }, data: { deactivatedAt: new Date() } });
    await f.get(token, '/api/v1/auth/me').expect(401);
  });

  it('writes LOGIN audit events for successful sign-ins', async () => {
    const email = uniqueEmail('auditlogin');
    const user = await f.user('PATIENT', { email });
    await post('/auth/login')
      .set('user-agent', 'audit-test')
      .send({ email, password: PASSWORD })
      .expect(200);
    const ev = await ownerDb.auditEvent.findFirstOrThrow({
      where: { actorId: user.id, action: 'LOGIN', outcome: 'ALLOWED' },
    });
    expect(ev).toMatchObject({ resource: 'Session', userAgent: 'audit-test' });
  });
});
