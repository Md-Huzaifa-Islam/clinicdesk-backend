import { DateTime } from 'luxon';
import { randomUUID } from 'node:crypto';
import { ownerDb, resetDb } from './db';
import { Fixtures, nextWeekdayAt } from './fixtures';
import { closeApp, getApp } from './http';

const TZ = 'America/New_York';
let f: Fixtures;

beforeAll(async () => {
  await resetDb();
  f = new Fixtures(await getApp());
});
afterAll(closeApp);

async function setup(opts: { bufferMin?: number; providers?: number } = {}) {
  const providers = [];
  for (let i = 0; i < (opts.providers ?? 1); i++)
    providers.push(
      await f.provider({ name: `Dr ${String.fromCharCode(65 + i)} ${randomUUID().slice(0, 4)}` }),
    );
  const service = await f.service(
    providers.map((p) => p.provider.id),
    { durationMin: 30, bufferMin: opts.bufferMin ?? 0 },
  );
  const desk = await f.user('FRONT_DESK', { mfaSecret: 'JBSWY3DPEHPK3PXPSCHEDULINGTEST23' });
  return { providers, service, deskToken: await f.tokenFor(desk) };
}

async function patientToken() {
  const { user, patient } = await f.patient();
  return { token: await f.tokenFor(user!), patient };
}

const book = (token: string, body: object) => f.post(token, '/api/v1/appointments', body);

describe('booking', () => {
  it('books a free slot and refuses everyone else at the same time (10 concurrent → 1)', async () => {
    const { providers, service } = await setup();
    const startsAt = nextWeekdayAt(10, 0, 3).toISOString();
    const patients = await Promise.all(Array.from({ length: 10 }, () => patientToken()));
    const results = await Promise.all(
      patients.map((p) =>
        book(p.token, {
          serviceId: service.id,
          providerId: providers[0].provider.id,
          startsAt,
          mode: 'IN_PERSON',
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(9);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('SLOT_TAKEN');
    const rows = await ownerDb.appointment.count({
      where: {
        providerId: providers[0].provider.id,
        startsAt: new Date(startsAt),
        status: 'BOOKED',
      },
    });
    expect(rows).toBe(1);
  });

  it('"first available" spreads concurrent bookings across providers', async () => {
    const { providers, service } = await setup({ providers: 3 });
    const startsAt = nextWeekdayAt(11, 0, 3).toISOString();
    const patients = await Promise.all(Array.from({ length: 4 }, () => patientToken()));
    const results = await Promise.all(
      patients.map((p) =>
        book(p.token, { serviceId: service.id, providerId: 'any', startsAt, mode: 'IN_PERSON' }),
      ),
    );
    const ok = results.filter((r) => r.status === 201);
    expect(ok).toHaveLength(3);
    expect(new Set(ok.map((r) => r.body.provider.id))).toEqual(
      new Set(providers.map((p) => p.provider.id)),
    );
    expect(results.filter((r) => r.status === 409)).toHaveLength(1);
  });

  it('enforces the service buffer in the database, not just the slot list', async () => {
    const { providers, service } = await setup({ bufferMin: 15 });
    const p = await patientToken();
    const start = nextWeekdayAt(9, 0, 4);
    await book(p.token, {
      serviceId: service.id,
      providerId: providers[0].provider.id,
      startsAt: start.toISOString(),
      mode: 'IN_PERSON',
    }).expect(201);
    // 09:30 is inside 09:00 + 30 min + 15 min buffer, so it's not offered…
    const day = DateTime.fromJSDate(start, { zone: TZ }).toISODate()!;
    const avail = await f
      .get(p.token, `/api/v1/availability?serviceId=${service.id}&from=${day}&to=${day}`)
      .expect(200);
    const offered = avail.body.days[0].slots.map((s: { startsAt: string }) =>
      DateTime.fromISO(s.startsAt, { zone: TZ }).toFormat('HH:mm'),
    );
    expect(offered).not.toContain('09:30');
    expect(offered).toContain('09:45');
    // …and a direct insert that ignores the engine is rejected by the exclusion constraint,
    // while one that starts after the buffer is fine.
    const other = await f.patient();
    await expect(
      f.appointment(
        other.patient.id,
        providers[0].provider.id,
        service.id,
        new Date(start.getTime() + 30 * 60_000),
      ),
    ).rejects.toThrow(/appointments_provider_no_overlap/);
    await expect(
      f.appointment(
        other.patient.id,
        providers[0].provider.id,
        service.id,
        new Date(start.getTime() + 45 * 60_000),
      ),
    ).resolves.toBeDefined();
  });

  it('stops a patient from being in two visits at once', async () => {
    const { providers, service } = await setup({ providers: 2 });
    const p = await patientToken();
    const startsAt = nextWeekdayAt(15, 0, 4).toISOString();
    await book(p.token, {
      serviceId: service.id,
      providerId: providers[0].provider.id,
      startsAt,
      mode: 'IN_PERSON',
    }).expect(201);
    const res = await book(p.token, {
      serviceId: service.id,
      providerId: providers[1].provider.id,
      startsAt,
      mode: 'IN_PERSON',
    }).expect(409);
    expect(res.body.error.code).toBe('SLOT_TAKEN');
  });

  it('rejects times that are not slots: outside hours, in the break, too soon, off the grid', async () => {
    const { providers, service } = await setup();
    const p = await patientToken();
    const body = (startsAt: Date) => ({
      serviceId: service.id,
      providerId: providers[0].provider.id,
      startsAt: startsAt.toISOString(),
      mode: 'IN_PERSON',
    });
    await book(p.token, body(nextWeekdayAt(7, 0, 3))).expect(409);
    await book(p.token, body(nextWeekdayAt(12, 0, 3))).expect(409);
    await book(p.token, body(nextWeekdayAt(10, 7, 3))).expect(409);
    await book(p.token, body(new Date(Date.now() + 30 * 60_000))).expect(409);
  });

  it('checks the visit mode against the service', async () => {
    const prov = await f.provider();
    const service = await f.service([prov.provider.id], { mode: 'TELEHEALTH' });
    const p = await patientToken();
    const res = await book(p.token, {
      serviceId: service.id,
      providerId: prov.provider.id,
      startsAt: nextWeekdayAt(10, 0, 3).toISOString(),
      mode: 'IN_PERSON',
    }).expect(400);
    expect(res.body.error.message).toMatch(/telehealth only/);
  });
});

describe('cancellation window', () => {
  it('lets patients cancel up to 24 h before, then only the clinic', async () => {
    const { providers, service, deskToken } = await setup();
    const p = await patientToken();
    const soon = await f.appointment(
      p.patient.id,
      providers[0].provider.id,
      service.id,
      new Date(Date.now() + 20 * 3_600_000),
    );
    const later = await f.appointment(
      p.patient.id,
      providers[0].provider.id,
      service.id,
      new Date(Date.now() + 72 * 3_600_000),
    );

    const late = await f
      .patch(p.token, `/api/v1/appointments/${soon.id}`, { action: 'cancel' })
      .expect(422);
    expect(late.body.error).toMatchObject({
      code: 'POLICY_VIOLATION',
      details: { cancellationWindowHours: 24 },
    });
    await f.patch(p.token, `/api/v1/appointments/${later.id}`, { action: 'cancel' }).expect(200);
    await f.patch(deskToken, `/api/v1/appointments/${soon.id}`, { action: 'cancel' }).expect(200);
  });

  it('follows the configured policy', async () => {
    const { providers, service } = await setup();
    const p = await patientToken();
    await ownerDb.setting.upsert({
      where: { key: 'policies' },
      create: { key: 'policies', value: { cancellationWindowHours: 2 } },
      update: { value: { cancellationWindowHours: 2 } },
    });
    const appt = await f.appointment(
      p.patient.id,
      providers[0].provider.id,
      service.id,
      new Date(Date.now() + 5 * 3_600_000),
    );
    await f.patch(p.token, `/api/v1/appointments/${appt.id}`, { action: 'cancel' }).expect(200);
    await ownerDb.setting.delete({ where: { key: 'policies' } });
  });

  it('reschedules atomically and frees the old slot', async () => {
    const { providers, service } = await setup();
    const p = await patientToken();
    const first = nextWeekdayAt(10, 0, 5);
    const second = nextWeekdayAt(14, 0, 5);
    const booked = await book(p.token, {
      serviceId: service.id,
      providerId: providers[0].provider.id,
      startsAt: first.toISOString(),
      mode: 'IN_PERSON',
      reason: 'Knee pain',
    }).expect(201);
    const moved = await f
      .patch(p.token, `/api/v1/appointments/${booked.body.id}`, {
        action: 'reschedule',
        startsAt: second.toISOString(),
      })
      .expect(200);
    expect(moved.body).toMatchObject({ rescheduledFromId: booked.body.id, status: 'BOOKED' });
    expect(new Date(moved.body.startsAt).getTime()).toBe(second.getTime());
    expect(
      (await ownerDb.appointment.findUniqueOrThrow({ where: { id: booked.body.id } })).status,
    ).toBe('CANCELLED');
    // The reason travelled with it, re-encrypted for the new row.
    const detail = await f.get(p.token, `/api/v1/appointments/${moved.body.id}`).expect(200);
    expect(detail.body.reason).toBe('Knee pain');
    const other = await patientToken();
    await book(other.token, {
      serviceId: service.id,
      providerId: providers[0].provider.id,
      startsAt: first.toISOString(),
      mode: 'IN_PERSON',
    }).expect(201);
  });

  it('flags waitlist entries when a slot opens and tells the front desk', async () => {
    const { providers, service, deskToken } = await setup();
    const p = await patientToken();
    const waiting = await f.patient();
    await f
      .post(deskToken, '/api/v1/waitlist', {
        patientId: waiting.patient.id,
        serviceId: service.id,
        note: 'Prefers mornings',
      })
      .expect(201);
    const appt = await f.appointment(
      p.patient.id,
      providers[0].provider.id,
      service.id,
      nextWeekdayAt(9, 0, 6),
    );
    await f.patch(p.token, `/api/v1/appointments/${appt.id}`, { action: 'cancel' }).expect(200);
    const list = await f.get(deskToken, '/api/v1/waitlist').expect(200);
    const entry = list.body.find(
      (e: { patient: { id: string } }) => e.patient.id === waiting.patient.id,
    );
    expect(entry).toMatchObject({
      note: 'Prefers mornings',
      slotOpenAt: appt.startsAt.toISOString(),
    });
    expect(
      await ownerDb.outboxMessage.count({ where: { kind: 'waitlistSlotOpen' } }),
    ).toBeGreaterThan(0);
  });
});

describe('front desk operations', () => {
  it('checks in today only, marks no-shows only after the start, and books walk-ins', async () => {
    const { providers, service, deskToken } = await setup();
    const p = await f.patient();
    const future = await f.appointment(
      p.patient.id,
      providers[0].provider.id,
      service.id,
      nextWeekdayAt(10, 0, 3),
    );
    await f.post(deskToken, `/api/v1/appointments/${future.id}/check-in`).expect(422);
    await f.post(deskToken, `/api/v1/appointments/${future.id}/no-show`).expect(422);

    const past = await f.appointment(
      p.patient.id,
      providers[0].provider.id,
      service.id,
      new Date(Date.now() - 2 * 3_600_000),
    );
    await f.post(deskToken, `/api/v1/appointments/${past.id}/no-show`).expect(201);
    expect((await ownerDb.appointment.findUniqueOrThrow({ where: { id: past.id } })).status).toBe(
      'NO_SHOW',
    );

    const walkIn = await f
      .post(deskToken, '/api/v1/appointments/walk-in', {
        patientId: p.patient.id,
        serviceId: service.id,
        providerId: providers[0].provider.id,
      })
      .expect(201);
    expect(walkIn.body).toMatchObject({ status: 'CHECKED_IN', walkIn: true });
    // The provider is now busy: a second walk-in for them is refused.
    const p2 = await f.patient();
    await f
      .post(deskToken, '/api/v1/appointments/walk-in', {
        patientId: p2.patient.id,
        serviceId: service.id,
        providerId: providers[0].provider.id,
      })
      .expect(409);
  });
});

describe('DST', () => {
  it('offers 09:00 local on the fall-back Sunday through the API', async () => {
    const prov = await f.provider({ hours: false });
    await ownerDb.providerHours.create({
      data: { providerId: prov.provider.id, weekday: 7, start: '09:00', end: '12:00' },
    });
    const service = await f.service([prov.provider.id]);
    const desk = await f.user('FRONT_DESK', { mfaSecret: 'JBSWY3DPEHPK3PXPSCHEDULINGTEST23' });
    const token = await f.tokenFor(desk);
    // Staff can see up to a year ahead; 2026-11-01 is the US fall-back day.
    const res = await f
      .get(token, `/api/v1/availability?serviceId=${service.id}&from=2026-11-01&to=2026-11-01`)
      .expect(200);
    if (DateTime.fromISO('2026-11-01', { zone: TZ }) < DateTime.now().setZone(TZ).startOf('day'))
      return; // date has passed
    const slots = res.body.days[0].slots.map((s: { startsAt: string }) => s.startsAt);
    expect(slots[0]).toBe('2026-11-01T14:00:00.000Z'); // 09:00 EST (UTC-5)
    expect(slots).toHaveLength(11); // 09:00 … 11:30 every 15 min
  });
});
