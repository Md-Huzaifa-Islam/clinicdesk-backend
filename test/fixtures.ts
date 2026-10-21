import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Role, ServiceMode, User } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/auth/password';
import { AuthService } from '../src/auth/auth.service';
import { CryptoService } from '../src/crypto/crypto.service';
import { ownerDb } from './db';

export const PASSWORD = 'Demo1234!';
let passwordHash: Promise<string> | undefined;
let n = 0;

export interface Actor {
  user: User;
  token: string;
  patientId?: string;
  providerId?: string;
}

export function uniqueEmail(prefix = 'user') {
  n++;
  return `${prefix}-${Date.now()}-${n}@test.dev`;
}

/** Arranges data with the app's own encryption keys, through the owner connection. */
export class Fixtures {
  readonly crypto: CryptoService;
  readonly auth: AuthService;
  readonly server: App;

  constructor(readonly app: NestExpressApplication) {
    this.crypto = app.get(CryptoService);
    this.auth = app.get(AuthService);
    this.server = app.getHttpServer();
  }

  async user(
    role: Role,
    opts: { email?: string; name?: string; mfaSecret?: string; verified?: boolean } = {},
  ) {
    const id = randomUUID();
    const email = opts.email ?? uniqueEmail(role.toLowerCase());
    passwordHash ??= hashPassword(PASSWORD);
    return ownerDb.user.create({
      data: {
        id,
        emailBlindIdx: this.crypto.blindIndex('email', email),
        emailEnc: this.crypto.encrypt('User', 'email', id, email),
        name: opts.name ?? `${role} ${n}`,
        passwordHash: await passwordHash,
        role,
        emailVerifiedAt: opts.verified === false ? null : new Date(),
        mfaEnabled: Boolean(opts.mfaSecret),
        mfaSecretEnc: opts.mfaSecret
          ? this.crypto.encrypt('User', 'mfaSecret', id, opts.mfaSecret)
          : null,
      },
    });
  }

  async patient(
    opts: {
      withUser?: boolean;
      firstName?: string;
      lastName?: string;
      dob?: string;
      phone?: string;
      email?: string;
    } = {},
  ) {
    const user =
      opts.withUser === false
        ? null
        : await this.user('PATIENT', {
            email: opts.email,
            name: `${opts.firstName ?? 'Pat'} ${opts.lastName ?? 'Ient'}`,
          });
    const id = randomUUID();
    const dob = opts.dob ?? '1980-04-12';
    const patient = await ownerDb.patient.create({
      data: {
        id,
        userId: user?.id ?? null,
        firstName: opts.firstName ?? 'Pat',
        lastName: opts.lastName ?? `Ient${n}`,
        dobEnc: this.crypto.encrypt('Patient', 'dob', id, dob),
        dobBlindIdx: this.crypto.blindIndex('dob', dob),
        phoneEnc: opts.phone ? this.crypto.encrypt('Patient', 'phone', id, opts.phone) : null,
        phoneBlindIdx: opts.phone ? this.crypto.blindIndex('phone', opts.phone) : null,
        addressEnc: this.crypto.encryptJson('Patient', 'address', id, {
          line1: '12 Elm St',
          city: 'Riverside',
          state: 'NY',
          zip: '10001',
        }),
        insuranceEnc: this.crypto.encryptJson('Patient', 'insurance', id, {
          carrier: 'Acme Health',
          memberId: 'ACM123456',
        }),
      },
    });
    return { user, patient };
  }

  async provider(opts: { name?: string; hours?: boolean } = {}) {
    const user = await this.user('PROVIDER', { name: opts.name ?? `Dr ${n}` });
    const provider = await ownerDb.provider.create({
      data: {
        id: randomUUID(),
        userId: user.id,
        displayName: opts.name ?? `Dr ${n}`,
        specialty: 'Family Medicine',
      },
    });
    if (opts.hours !== false) {
      await ownerDb.providerHours.createMany({
        data: [1, 2, 3, 4, 5].map((weekday) => ({
          providerId: provider.id,
          weekday,
          start: '09:00',
          end: '17:00',
          breakStart: '12:00',
          breakEnd: '13:00',
        })),
      });
    }
    return { user, provider };
  }

  async service(
    providerIds: string[],
    opts: { durationMin?: number; bufferMin?: number; mode?: ServiceMode; name?: string } = {},
  ) {
    const service = await ownerDb.service.create({
      data: {
        id: randomUUID(),
        name: opts.name ?? `Visit ${n++}`,
        durationMin: opts.durationMin ?? 30,
        bufferMin: opts.bufferMin ?? 0,
        mode: opts.mode ?? 'BOTH',
      },
    });
    await ownerDb.providerService.createMany({
      data: providerIds.map((providerId) => ({ providerId, serviceId: service.id })),
    });
    return service;
  }

  async appointment(
    patientId: string,
    providerId: string,
    serviceId: string,
    startsAt: Date,
    opts: {
      minutes?: number;
      status?: 'BOOKED' | 'CHECKED_IN' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW';
      mode?: 'IN_PERSON' | 'TELEHEALTH';
      createdById?: string;
    } = {},
  ) {
    const endsAt = new Date(startsAt.getTime() + (opts.minutes ?? 30) * 60_000);
    return ownerDb.appointment.create({
      data: {
        id: randomUUID(),
        patientId,
        providerId,
        serviceId,
        startsAt,
        endsAt,
        blockedUntil: endsAt,
        mode: opts.mode ?? 'IN_PERSON',
        status: opts.status ?? 'BOOKED',
        createdById: opts.createdById ?? randomUUID(),
      },
    });
  }

  /** A session for `user`, as if the password and MFA steps had passed. */
  async tokenFor(user: User): Promise<string> {
    const session = await this.auth.startSession(user, { ip: '127.0.0.1', userAgent: 'jest' });
    return session.accessToken;
  }

  get(token: string, url: string) {
    return request(this.server).get(url).set('authorization', `Bearer ${token}`);
  }
  post(token: string, url: string, body?: object) {
    return request(this.server)
      .post(url)
      .set('authorization', `Bearer ${token}`)
      .send(body ?? {});
  }
  patch(token: string, url: string, body?: object) {
    return request(this.server)
      .patch(url)
      .set('authorization', `Bearer ${token}`)
      .send(body ?? {});
  }
  put(token: string, url: string, body?: object) {
    return request(this.server)
      .put(url)
      .set('authorization', `Bearer ${token}`)
      .send(body ?? {});
  }
  delete(token: string, url: string) {
    return request(this.server).delete(url).set('authorization', `Bearer ${token}`);
  }
}

/** Next weekday (Mon–Fri) at the given clinic-local hour, at least `daysAhead` days out. */
export function nextWeekdayAt(hour: number, minute = 0, daysAhead = 2): Date {
  const { DateTime } = require('luxon') as typeof import('luxon');
  let d = DateTime.now()
    .setZone('America/New_York')
    .plus({ days: daysAhead })
    .set({ hour, minute, second: 0, millisecond: 0 });
  while (d.weekday > 5) d = d.plus({ days: 1 });
  return d.toJSDate();
}
