import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import type { Fixtures } from './fixtures';
import { PASSWORD, uniqueEmail } from './fixtures';

/**
 * The strict per-IP limit covers credential endpoints only. Session refresh runs on every page
 * load, so it must not share that budget (it did once: users got bounced to the login page).
 */
let app: NestExpressApplication;
let fixtures: Fixtures;

beforeAll(async () => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '5';
  // Required after setting the env: the limit is read when the controller module loads.
  const { createApp } = require('../src/app') as typeof import('../src/app');
  const { Fixtures: F } = require('./fixtures') as typeof import('./fixtures');
  app = await createApp();
  await app.init();
  fixtures = new F(app);
});
afterAll(() => app.close());

it('limits logins strictly but lets a signed-in user refresh freely', async () => {
  const email = uniqueEmail('rl');
  await fixtures.user('PATIENT', { email });
  const login = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  const raw = login.headers['set-cookie'] as unknown as string[];
  const get = (list: string[], name: string) =>
    list
      .find((c) => c.startsWith(`${name}=`))!
      .split(';')[0]
      .slice(name.length + 1);
  let refresh = get(raw, 'cd_refresh');
  let csrf = get(raw, 'cd_csrf');
  for (let i = 0; i < 12; i++) {
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('cookie', `cd_refresh=${refresh}; cd_csrf=${csrf}`)
      .set('x-csrf-token', csrf)
      .expect(200);
    const set = res.headers['set-cookie'] as unknown as string[];
    refresh = get(set, 'cd_refresh');
    csrf = get(set, 'cd_csrf');
  }
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++)
    statuses.push(
      (
        await request(app.getHttpServer())
          .post('/api/v1/auth/login')
          .send({ email, password: 'wrong-Pass1!' })
      ).status,
    );
  expect(statuses).toContain(429);
});
