/**
 * Spec §10: a table-driven test that hits every PHI endpoint as each role, plus a provider
 * without a care relationship, and asserts allow/deny against the spec §3 matrix.
 *
 * "allow" = access control let the request through (any status but 401/403; GETs must be
 * 200). "deny" = 403. Every target belongs to patient A ("self").
 */
import request from 'supertest';
import { ownerDb, resetDb } from './db';
import { Fixtures, nextWeekdayAt } from './fixtures';
import { closeApp, getApp } from './http';
import { ACTORS, buildWorld, PDF, type ActorName, type World } from './world';

type Verdict = 'allow' | 'deny';
type Row = [
  self: Verdict,
  otherPatient: Verdict,
  frontDesk: Verdict,
  careProvider: Verdict,
  otherProvider: Verdict,
  admin: Verdict,
];

interface Case {
  name: string;
  method: 'get' | 'post' | 'patch' | 'put' | 'delete';
  path: (w: World) => string;
  body?: (w: World) => object;
  upload?: { category: string };
  expect: Row;
  /** For list endpoints: does the response include patient A's data? (checked when allowed) */
  sees?: (body: unknown, w: World) => boolean;
  seesExpect?: Partial<Record<ActorName, boolean>>;
}

const A = 'allow' as const;
const D = 'deny' as const;

const json = (b: unknown) => JSON.stringify(b);

const CASES: Case[] = [
  // ---- demographics (spec row: view patient demographics) ----
  {
    name: 'GET /me/profile (own record)',
    method: 'get',
    path: () => '/me/profile',
    expect: [A, A, D, D, D, D],
  },
  {
    name: 'GET /patients/:id chart header',
    method: 'get',
    path: (w) => `/patients/${w.patientA.id}`,
    expect: [D, D, A, A, D, A],
  },
  {
    name: 'PATCH /patients/:id demographics',
    method: 'patch',
    path: (w) => `/patients/${w.patientA.id}`,
    body: () => ({ phone: '555-201-3344' }),
    expect: [D, D, A, D, D, A],
  },
  {
    name: 'GET /patients?q= search (blind index + name)',
    method: 'get',
    path: (w) => `/patients?q=${encodeURIComponent(w.patientA.lastName)}`,
    expect: [D, D, A, A, A, A],
    sees: (b, w) => json(b).includes(w.patientA.id),
    seesExpect: { frontDesk: true, careProvider: true, otherProvider: false, admin: true },
  },
  {
    name: 'POST /patients register',
    method: 'post',
    path: () => '/patients',
    body: () => ({ firstName: 'Walk', lastName: 'In', dob: '1999-09-09' }),
    expect: [D, D, A, D, D, A],
  },
  {
    name: 'POST /patients/:id/care-assignments',
    method: 'post',
    path: (w) => `/patients/${w.patientA.id}/care-assignments`,
    body: (w) => ({ providerId: w.careProvider.id, reason: 'PCP' }),
    expect: [D, D, A, D, D, A],
  },

  // ---- appointments (spec row: book/reschedule; own schedule for providers) ----
  {
    name: 'GET /me/appointments',
    method: 'get',
    path: () => '/me/appointments',
    expect: [A, A, D, D, D, D],
  },
  {
    name: 'GET /patients/:id/appointments',
    method: 'get',
    path: (w) => `/patients/${w.patientA.id}/appointments`,
    expect: [D, D, A, A, D, A],
  },
  {
    name: 'GET /appointments/:id',
    method: 'get',
    path: (w) => `/appointments/${w.futureAppt.id}`,
    expect: [A, D, A, A, D, A],
  },
  {
    name: 'GET /appointments calendar',
    method: 'get',
    path: () =>
      `/appointments?from=${encodeURIComponent(new Date(Date.now() - 30 * 86_400_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 10 * 86_400_000).toISOString())}`,
    expect: [A, A, A, A, A, A],
    sees: (b, w) => json(b).includes(w.futureAppt.id),
    seesExpect: {
      self: true,
      otherPatient: false,
      frontDesk: true,
      careProvider: true,
      otherProvider: false,
      admin: true,
    },
  },
  {
    name: 'POST /appointments book for patient A',
    method: 'post',
    path: () => '/appointments',
    body: (w) => ({
      serviceId: w.service.id,
      providerId: w.careProvider.id,
      startsAt: nextWeekdayAt(14, 0, 6).toISOString(),
      mode: 'IN_PERSON',
      patientId: w.patientA.id,
    }),
    expect: [A, D, A, A, D, A],
  },
  {
    name: 'POST /appointments/:id/check-in',
    method: 'post',
    path: (w) => `/appointments/${w.futureAppt.id}/check-in`,
    expect: [D, D, A, A, D, A],
  },
  {
    name: 'POST /appointments/:id/no-show',
    method: 'post',
    path: (w) => `/appointments/${w.futureAppt.id}/no-show`,
    expect: [D, D, A, A, D, A],
  },
  {
    name: 'POST /appointments/:id/video-room',
    method: 'post',
    path: (w) => `/appointments/${w.futureAppt.id}/video-room`,
    expect: [A, D, D, A, D, D],
  },
  {
    name: 'GET /waitlist',
    method: 'get',
    path: () => '/waitlist',
    expect: [D, D, A, A, A, A],
    sees: (b, w) => json(b).includes(w.waitlistId),
    seesExpect: { frontDesk: true, careProvider: true, otherProvider: false, admin: true },
  },
  {
    name: 'POST /waitlist',
    method: 'post',
    path: () => '/waitlist',
    body: (w) => ({ patientId: w.patientA.id, serviceId: w.service.id }),
    expect: [D, D, A, A, D, A],
  },

  // ---- intake (clinical history: never front desk) ----
  {
    name: 'GET /me/intake/:appointmentId',
    method: 'get',
    path: (w) => `/me/intake/${w.futureAppt.id}`,
    expect: [A, D, D, D, D, D],
  },
  {
    name: 'GET /patients/:id/intake',
    method: 'get',
    path: (w) => `/patients/${w.patientA.id}/intake`,
    expect: [D, D, D, A, D, A],
  },

  // ---- clinical notes (provider: assigned; admin: read-only) ----
  {
    name: 'GET /patients/:id/encounters',
    method: 'get',
    path: (w) => `/patients/${w.patientA.id}/encounters`,
    expect: [D, D, D, A, D, A],
  },
  {
    name: 'GET /encounters/:id',
    method: 'get',
    path: (w) => `/encounters/${w.encSignedId}`,
    expect: [D, D, D, A, D, A],
  },
  {
    name: 'POST /encounters start note',
    method: 'post',
    path: () => '/encounters',
    body: (w) => ({ appointmentId: w.futureAppt.id }),
    expect: [D, D, D, A, D, D],
  },
  {
    name: 'PATCH /encounters/:id save draft',
    method: 'patch',
    path: (w) => `/encounters/${w.encDraftId}`,
    body: () => ({ soap: { subjective: 'Headache', objective: '', assessment: '', plan: '' } }),
    expect: [D, D, D, A, D, D],
  },
  {
    name: 'POST /encounters/:id/sign',
    method: 'post',
    path: (w) => `/encounters/${w.encDraftId}/sign`,
    expect: [D, D, D, A, D, D],
  },
  {
    name: 'POST /encounters/:id/amend',
    method: 'post',
    path: (w) => `/encounters/${w.encSignedId}/amend`,
    body: () => ({ reason: 'Corrected dose' }),
    expect: [D, D, D, A, D, D],
  },
  {
    name: 'POST /visit-summaries',
    method: 'post',
    path: () => '/visit-summaries',
    body: (w) => ({ encounterId: w.encSignedId, content: 'Summary', share: false }),
    expect: [D, D, D, A, D, D],
  },
  {
    name: 'GET /patients/:id/visit-summaries',
    method: 'get',
    path: (w) => `/patients/${w.patientA.id}/visit-summaries`,
    expect: [D, D, D, A, D, A],
  },
  {
    name: 'GET /me/visit-summaries/:id',
    method: 'get',
    path: (w) => `/me/visit-summaries/${w.summaryId}`,
    expect: [A, D, D, D, D, D],
  },
  {
    name: 'GET /me/visit-summaries',
    method: 'get',
    path: () => '/me/visit-summaries',
    expect: [A, A, D, D, D, D],
  },

  // ---- documents (front desk: non-clinical only) ----
  {
    name: 'GET /me/documents',
    method: 'get',
    path: () => '/me/documents',
    expect: [A, A, D, D, D, D],
  },
  {
    name: 'GET /patients/:id/documents',
    method: 'get',
    path: (w) => `/patients/${w.patientA.id}/documents`,
    expect: [D, D, A, A, D, A],
  },
  {
    name: 'GET /documents/:id/url shared LAB',
    method: 'get',
    path: (w) => `/documents/${w.docs.labShared}/url`,
    expect: [A, D, D, A, D, A],
  },
  {
    name: 'GET /documents/:id/url own ID upload',
    method: 'get',
    path: (w) => `/documents/${w.docs.idOwn}/url`,
    expect: [A, D, A, A, D, A],
  },
  {
    name: 'GET /documents/:id/url unshared CLINICAL',
    method: 'get',
    path: (w) => `/documents/${w.docs.clinicalHidden}/url`,
    expect: [D, D, D, A, D, A],
  },
  {
    name: 'POST /me/documents upload',
    method: 'post',
    path: () => '/me/documents',
    upload: { category: 'ID' },
    expect: [A, A, D, D, D, D],
  },
  {
    name: 'POST /patients/:id/documents LAB',
    method: 'post',
    path: (w) => `/patients/${w.patientA.id}/documents`,
    upload: { category: 'LAB' },
    expect: [D, D, D, A, D, A],
  },
  {
    name: 'POST /patients/:id/documents INSURANCE',
    method: 'post',
    path: (w) => `/patients/${w.patientA.id}/documents`,
    upload: { category: 'INSURANCE' },
    expect: [D, D, A, A, D, A],
  },
  {
    name: 'PATCH /documents/:id share CLINICAL',
    method: 'patch',
    path: (w) => `/documents/${w.docs.clinicalHidden}`,
    body: () => ({ sharedWithPatient: false }),
    expect: [D, D, D, A, D, A],
  },

  // ---- messaging (no admin access) ----
  {
    name: 'GET /threads',
    method: 'get',
    path: () => '/threads',
    expect: [A, A, A, A, A, D],
    sees: (b, w) => json(b).includes(w.threadId),
    seesExpect: {
      self: true,
      otherPatient: false,
      frontDesk: true,
      careProvider: true,
      otherProvider: false,
    },
  },
  {
    name: 'GET /threads/:id',
    method: 'get',
    path: (w) => `/threads/${w.threadId}`,
    expect: [A, D, A, A, D, D],
  },
  {
    name: 'POST /threads/:id/messages',
    method: 'post',
    path: (w) => `/threads/${w.threadId}/messages`,
    body: () => ({ body: 'Hello' }),
    expect: [A, D, A, A, D, D],
  },
  {
    name: 'POST /threads (staff start, for A)',
    method: 'post',
    path: () => '/threads',
    body: (w) => ({ subject: 'Lab results', body: 'Please call us', patientId: w.patientA.id }),
    expect: [A, D, A, A, D, D],
  },

  // ---- recalls ----
  {
    name: 'GET /recalls',
    method: 'get',
    path: () => '/recalls',
    expect: [D, D, A, A, A, A],
    sees: (b, w) => json(b).includes(w.recallId),
    seesExpect: { frontDesk: true, careProvider: true, otherProvider: false, admin: true },
  },
  {
    name: 'POST /recalls order follow-up',
    method: 'post',
    path: () => '/recalls',
    body: (w) => ({ patientId: w.patientA.id, dueInMonths: 3, note: 'BP check' }),
    expect: [D, D, D, A, D, D],
  },
  {
    name: 'PATCH /recalls/:id done',
    method: 'patch',
    path: (w) => `/recalls/${w.recallId}`,
    body: () => ({ done: false }),
    expect: [D, D, A, A, D, D],
  },

  // ---- break-glass (providers only; the care provider already has access → 409) ----
  {
    name: 'POST /patients/:id/break-glass (role check)',
    method: 'post',
    path: (w) => `/patients/${w.patientA.id}/break-glass`,
    body: () => ({ reason: 'x' }),
    expect: [D, D, D, A, A, D],
  },

  // ---- audit & privacy ----
  {
    name: 'GET /audit',
    method: 'get',
    path: (w) => `/audit?patientId=${w.patientA.id}`,
    expect: [D, D, D, D, D, A],
  },
  {
    name: 'GET /audit/verify-chain',
    method: 'get',
    path: () => '/audit/verify-chain',
    expect: [D, D, D, D, D, A],
  },
  {
    name: 'GET /audit/export.csv',
    method: 'get',
    path: (w) => `/audit/export.csv?patientId=${w.patientA.id}`,
    expect: [D, D, D, D, D, A],
  },
  {
    name: 'GET /me/access-history',
    method: 'get',
    path: () => '/me/access-history',
    expect: [A, A, D, D, D, D],
    sees: (b) =>
      Array.isArray(b) &&
      b.some(
        (e: { actorName?: string; resource?: string }) =>
          e.actorName === 'Dr Care' && e.resource === 'Encounter',
      ),
    seesExpect: { self: true, otherPatient: false },
  },
  { name: 'POST /me/export', method: 'post', path: () => '/me/export', expect: [A, A, D, D, D, D] },
  {
    name: 'GET /me/deletion-request',
    method: 'get',
    path: () => '/me/deletion-request',
    expect: [A, A, D, D, D, D],
  },
  {
    name: 'GET /admin/deletion-requests',
    method: 'get',
    path: () => '/admin/deletion-requests',
    expect: [D, D, D, D, D, A],
  },

  // ---- clinic administration ----
  {
    name: 'GET /admin/staff',
    method: 'get',
    path: () => '/admin/staff',
    expect: [D, D, D, D, D, A],
  },
  {
    name: 'GET /admin/analytics',
    method: 'get',
    path: () => '/admin/analytics',
    expect: [D, D, D, D, D, A],
  },
  {
    name: 'GET /intake-templates',
    method: 'get',
    path: () => '/intake-templates',
    expect: [D, D, D, D, D, A],
  },
  {
    name: 'GET /admin/services',
    method: 'get',
    path: () => '/admin/services',
    expect: [D, D, D, D, D, A],
  },
  {
    name: 'GET /admin/providers/:id/hours',
    method: 'get',
    path: (w) => `/admin/providers/${w.careProvider.id}/hours`,
    expect: [D, D, D, D, D, A],
  },
];

let f: Fixtures;
let w: World;

beforeAll(async () => {
  await resetDb();
  f = new Fixtures(await getApp());
  w = await buildWorld(f);
  // An access only patient A's history should show.
  await f.get(w.actors.careProvider.token, `/api/v1/encounters/${w.encSignedId}`).expect(200);
});
afterAll(closeApp);

const table = CASES.flatMap((c) =>
  ACTORS.map((actor, i) => ({ case: c, actor, verdict: c.expect[i] })),
);

it('covers at least 60 access-control cases across 6 actors', () => {
  expect(table.length).toBeGreaterThanOrEqual(60);
  expect(new Set(table.map((t) => t.actor)).size).toBe(6);
});

describe.each(CASES)('$name', (c) => {
  it.each(ACTORS.map((actor, i) => ({ actor, verdict: c.expect[i] })))(
    '$actor → $verdict',
    async ({ actor, verdict }) => {
      const token = w.actors[actor].token;
      const url = `/api/v1${c.path(w)}`;
      let req = request(f.server)[c.method](url).set('authorization', `Bearer ${token}`);
      if (c.upload)
        req = req
          .field('category', c.upload.category)
          .attach('file', PDF, { filename: 'scan.pdf', contentType: 'application/pdf' });
      else if (c.body) req = req.send(c.body(w));
      const res = await req;

      if (verdict === 'deny') {
        expect({ status: res.status, body: res.body }).toMatchObject({ status: 403 });
        return;
      }
      expect([401, 403]).not.toContain(res.status);
      if (c.method === 'get') expect(res.status).toBe(200);
      if (c.sees && c.seesExpect?.[actor] !== undefined) {
        expect(c.sees(res.body, w)).toBe(c.seesExpect[actor]);
      }
    },
  );
});

describe('denials are audited', () => {
  it('writes a DENIED event naming the patient for a provider without a care relationship', async () => {
    const res = await f
      .get(w.actors.otherProvider.token, `/api/v1/patients/${w.patientA.id}`)
      .expect(403);
    expect(res.body.error.code).toBe('NO_CARE_RELATIONSHIP');
    const ev = await ownerDb.auditEvent.findFirst({
      where: {
        actorId: w.actors.otherProvider.user.id,
        patientId: w.patientA.id,
        outcome: 'DENIED',
        resource: 'Patient',
      },
      orderBy: { id: 'desc' },
    });
    expect(ev).not.toBeNull();
  });

  it('writes a DENIED event when the role lacks the capability', async () => {
    await f
      .get(w.actors.frontDesk.token, `/api/v1/patients/${w.patientA.id}/encounters`)
      .expect(403);
    const ev = await ownerDb.auditEvent.findFirst({
      where: {
        actorId: w.actors.frontDesk.user.id,
        patientId: w.patientA.id,
        outcome: 'DENIED',
        resource: 'Encounter',
      },
      orderBy: { id: 'desc' },
    });
    expect(ev?.reason).toContain('lacks clinical.read');
  });
});
