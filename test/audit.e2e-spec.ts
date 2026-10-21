import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { AuditService } from '../src/audit/audit.service';
import { AUDIT_PHI, NOT_PHI } from '../src/common/metadata';
import { appDb, ownerDb, resetDb } from './db';
import { Fixtures } from './fixtures';
import { closeApp, getApp } from './http';
import { buildWorld, type World } from './world';

let f: Fixtures;
let w: World;

beforeAll(async () => {
  await resetDb();
  f = new Fixtures(await getApp());
  w = await buildWorld(f);
});
afterAll(closeApp);

interface RouteInfo {
  route: string;
  phi?: { resource: string; action: string };
  notPhi?: string;
}

/** Every HTTP route the app exposes, read from Nest's controller metadata. */
function routes(): RouteInfo[] {
  const out: RouteInfo[] = [];
  for (const mod of f.app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const ctrl = wrapper.metatype as (new (...a: never[]) => object) | undefined;
      if (!ctrl) continue;
      const base = Reflect.getMetadata(PATH_METADATA, ctrl) as string;
      for (const key of Object.getOwnPropertyNames(ctrl.prototype)) {
        const handler = ctrl.prototype[key as keyof object] as unknown;
        if (key === 'constructor' || typeof handler !== 'function') continue;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
        if (path === undefined) continue;
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
        out.push({
          route: `${method} /${[base, path].filter((p) => p && p !== '/').join('/')}`,
          phi: Reflect.getMetadata(AUDIT_PHI, handler),
          notPhi: Reflect.getMetadata(NOT_PHI, handler),
        });
      }
    }
  }
  return out;
}

describe('route meta-test (spec §8)', () => {
  it('every route declares @AuditPhi or @NotPhi', () => {
    const all = routes();
    expect(all.length).toBeGreaterThan(80);
    const missing = all.filter((r) => !r.phi && !r.notPhi).map((r) => r.route);
    expect(missing).toEqual([]);
    const both = all.filter((r) => r.phi && r.notPhi).map((r) => r.route);
    expect(both).toEqual([]);
  });

  it('every route that touches a patient path is a PHI route', () => {
    const suspicious = routes().filter(
      (r) =>
        /patients|me\/(profile|appointments|documents|intake|visit|access|export)|encounters|threads|documents|visit-summaries|recalls|waitlist|intake-submissions/.test(
          r.route,
        ) && !r.phi,
    );
    expect(suspicious.map((r) => r.route)).toEqual([]);
  });

  it('lists the PHI surface', () => {
    const phi = routes().filter((r) => r.phi);
    expect(phi.length).toBeGreaterThanOrEqual(50);
  });
});

describe('every PHI read is audited', () => {
  const reads: [string, (w: World) => string, keyof World['actors'], string][] = [
    ['chart', (w) => `/patients/${w.patientA.id}`, 'frontDesk', 'Patient'],
    ['own profile', () => '/me/profile', 'self', 'Patient'],
    [
      'appointments',
      (w) => `/patients/${w.patientA.id}/appointments`,
      'careProvider',
      'Appointment',
    ],
    ['appointment', (w) => `/appointments/${w.futureAppt.id}`, 'frontDesk', 'Appointment'],
    [
      'intake answers',
      (w) => `/patients/${w.patientA.id}/intake`,
      'careProvider',
      'IntakeSubmission',
    ],
    ['encounters', (w) => `/patients/${w.patientA.id}/encounters`, 'admin', 'Encounter'],
    ['encounter', (w) => `/encounters/${w.encSignedId}`, 'careProvider', 'Encounter'],
    [
      'summaries',
      (w) => `/patients/${w.patientA.id}/visit-summaries`,
      'careProvider',
      'VisitSummary',
    ],
    ['own summary', (w) => `/me/visit-summaries/${w.summaryId}`, 'self', 'VisitSummary'],
    ['documents', (w) => `/patients/${w.patientA.id}/documents`, 'frontDesk', 'Document'],
    ['download URL', (w) => `/documents/${w.docs.labShared}/url`, 'careProvider', 'Document'],
    ['thread', (w) => `/threads/${w.threadId}`, 'frontDesk', 'Thread'],
    ['recalls', () => '/recalls', 'frontDesk', 'RecallTask'],
    ['search', (w) => `/patients?q=${w.patientA.lastName}`, 'frontDesk', 'Patient'],
  ];

  it.each(reads)('%s', async (_name, path, actor, resource) => {
    const before = await ownerDb.auditEvent.count({
      where: {
        patientId: w.patientA.id,
        actorId: w.actors[actor].user.id,
        resource,
        action: 'READ',
        outcome: 'ALLOWED',
      },
    });
    await f
      .get(w.actors[actor].token, `/api/v1${path(w)}`)
      .set('user-agent', 'audit-spec')
      .expect(200);
    const events = await ownerDb.auditEvent.findMany({
      where: {
        patientId: w.patientA.id,
        actorId: w.actors[actor].user.id,
        resource,
        action: 'READ',
        outcome: 'ALLOWED',
      },
      orderBy: { id: 'desc' },
    });
    expect(events.length).toBe(before + 1);
    expect(events[0]).toMatchObject({
      actorRole: w.actors[actor].user.role,
      userAgent: 'audit-spec',
      ip: expect.any(String),
    });
  });

  it('records the fields that were accessed', async () => {
    await f.get(w.actors.frontDesk.token, `/api/v1/patients/${w.patientA.id}`).expect(200);
    const ev = await ownerDb.auditEvent.findFirstOrThrow({
      where: { actorId: w.actors.frontDesk.user.id, resource: 'Patient', action: 'READ' },
      orderBy: { id: 'desc' },
    });
    expect(ev.fields).toEqual(expect.arrayContaining(['dob', 'phone', 'address', 'insurance']));
  });

  it('fails closed: if the audit write fails, the PHI is not returned', async () => {
    const audit = f.app.get(AuditService);
    const spy = jest.spyOn(audit, 'append').mockRejectedValueOnce(new Error('audit store down'));
    const res = await f.get(w.actors.frontDesk.token, `/api/v1/patients/${w.patientA.id}`);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(w.patientA.firstName);
    expect(JSON.stringify(res.body)).not.toContain('1985-12-10');
  });
});

describe('append-only audit table', () => {
  it('the app role cannot UPDATE, DELETE or TRUNCATE audit rows (grants)', async () => {
    await expect(
      appDb.$executeRawUnsafe(`UPDATE audit_events SET resource = 'x' WHERE id = 1`),
    ).rejects.toThrow(/permission denied/);
    await expect(appDb.$executeRawUnsafe(`DELETE FROM audit_events WHERE id = 1`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(appDb.$executeRawUnsafe(`TRUNCATE audit_events`)).rejects.toThrow(
      /permission denied/,
    );
    // It can still read and insert (that's how the API works).
    await expect(appDb.auditEvent.count()).resolves.toBeGreaterThan(0);
  });

  it('even the schema owner cannot UPDATE or DELETE (trigger)', async () => {
    await expect(
      ownerDb.$executeRawUnsafe(`UPDATE audit_events SET resource = 'x' WHERE id = 1`),
    ).rejects.toThrow(/append-only/);
    await expect(
      ownerDb.$executeRawUnsafe(`DELETE FROM audit_events WHERE id = 1`),
    ).rejects.toThrow(/append-only/);
    await expect(ownerDb.$executeRawUnsafe(`TRUNCATE audit_events`)).rejects.toThrow(/append-only/);
  });
});

describe('hash chain', () => {
  it('stays consistent under concurrent writers', async () => {
    const audit = f.app.get(AuditService);
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        audit.append([{ resource: 'Test', action: 'READ', reason: `concurrent ${i}` }]),
      ),
    );
    const res = await f.get(w.actors.admin.token, '/api/v1/audit/verify-chain').expect(200);
    expect(res.body).toMatchObject({ ok: true });
    expect(res.body.checked).toBe(await ownerDb.auditEvent.count());
  });

  /** Tampering needs superuser powers (triggers off): exactly what an attacker with DB access would do. */
  async function tamper(sql: string) {
    await ownerDb.$transaction([
      ownerDb.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`),
      ownerDb.$executeRawUnsafe(sql),
    ]);
  }

  it('detects a modified row', async () => {
    const target = await ownerDb.auditEvent.findFirstOrThrow({
      where: { patientId: w.patientA.id },
      orderBy: { id: 'asc' },
    });
    const original = target.actorName;
    await tamper(`UPDATE audit_events SET actor_name = 'Someone Else' WHERE id = ${target.id}`);
    const res = await f.get(w.actors.admin.token, '/api/v1/audit/verify-chain').expect(200);
    expect(res.body).toMatchObject({ ok: false, firstBrokenId: target.id.toString() });
    expect(res.body.problem).toMatch(/modified/);
    await tamper(
      `UPDATE audit_events SET actor_name = ${original === null ? 'NULL' : `'${original.replace(/'/g, "''")}'`} WHERE id = ${target.id}`,
    );
    expect(
      (await f.get(w.actors.admin.token, '/api/v1/audit/verify-chain').expect(200)).body.ok,
    ).toBe(true);
  });

  it('detects a deleted row', async () => {
    const rows = await ownerDb.auditEvent.findMany({ orderBy: { id: 'asc' }, take: 5 });
    await tamper(`DELETE FROM audit_events WHERE id = ${rows[2].id}`);
    const res = await f.get(w.actors.admin.token, '/api/v1/audit/verify-chain').expect(200);
    expect(res.body).toMatchObject({ ok: false, firstBrokenId: rows[3].id.toString() });
    expect(res.body.problem).toMatch(/removed/);
  });
});

describe('break-glass', () => {
  it('requires a typed reason, grants 60 minutes and flags every access', async () => {
    const other = w.actors.otherProvider;
    await f.get(other.token, `/api/v1/patients/${w.patientA.id}`).expect(403);
    const short = await f
      .post(other.token, `/api/v1/patients/${w.patientA.id}/break-glass`, { reason: 'urgent' })
      .expect(400);
    expect(short.body.error.code).toBe('VALIDATION_FAILED');

    const reason = 'Patient unresponsive in the ER, need allergy list';
    const res = await f
      .post(other.token, `/api/v1/patients/${w.patientA.id}/break-glass`, { reason })
      .expect(201);
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);

    const bg = await ownerDb.auditEvent.findFirstOrThrow({
      where: { actorId: other.user.id, action: 'BREAK_GLASS' },
    });
    expect(bg).toMatchObject({ patientId: w.patientA.id, reason });

    const chart = await f.get(other.token, `/api/v1/patients/${w.patientA.id}`).expect(200);
    expect(chart.body.access.via).toBe('breakGlass');
    await f.get(other.token, `/api/v1/encounters/${w.encSignedId}`).expect(200);
    const reads = await ownerDb.auditEvent.findMany({
      where: {
        actorId: other.user.id,
        patientId: w.patientA.id,
        action: 'READ',
        outcome: 'ALLOWED',
      },
    });
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(reads.every((r) => r.reason === reason)).toBe(true);

    // The patient sees it, flagged.
    const history = await f.get(w.actors.self.token, '/api/v1/me/access-history').expect(200);
    expect(
      history.body.some(
        (e: { breakGlass: boolean; actorName: string }) =>
          e.breakGlass && e.actorName === 'Dr Other',
      ),
    ).toBe(true);

    // Expired grant → access gone.
    await ownerDb.breakGlassGrant.updateMany({
      where: { userId: other.user.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await f.get(other.token, `/api/v1/patients/${w.patientA.id}`).expect(403);
  });

  it('is refused for a provider who already has a care relationship', async () => {
    await f
      .post(w.actors.careProvider.token, `/api/v1/patients/${w.patientA.id}/break-glass`, {
        reason: 'Checking something important here',
      })
      .expect(409);
  });
});
