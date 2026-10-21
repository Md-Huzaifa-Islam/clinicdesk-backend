import JSZip from 'jszip';
import request from 'supertest';
import { totpNow } from '../src/auth/totp';
import { AutomationsService } from '../src/automations/automations.service';
import { NotifyService } from '../src/notify/notify.service';
import { TEMPLATES } from '../src/notify/templates';
import { PrismaService } from '../src/prisma/prisma.service';
import { SettingsService } from '../src/settings/settings.service';
import { ownerDb, resetDb } from './db';
import { Fixtures, PASSWORD } from './fixtures';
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

const HOUR = 3_600_000;

describe('SOAP notes', () => {
  it('drafts, signs, locks, and amends as a new version', async () => {
    const doc = w.actors.careProvider.token;
    const started = await f
      .post(doc, '/api/v1/encounters', { appointmentId: w.futureAppt.id })
      .expect(201);
    expect(started.body.id).toBe(w.encDraftId); // reopens the existing draft

    await f.post(doc, `/api/v1/encounters/${w.encDraftId}/sign`).expect(400); // assessment + plan required
    const soap = {
      subjective: 'Sore throat 3 days',
      objective: 'T 37.9, tonsils red',
      assessment: 'Pharyngitis',
      plan: 'Rapid strep; fluids',
    };
    await f.patch(doc, `/api/v1/encounters/${w.encDraftId}`, { soap }).expect(200);
    const signed = await f.post(doc, `/api/v1/encounters/${w.encDraftId}/sign`).expect(201);
    expect(signed.body).toMatchObject({ status: 'SIGNED', version: 1, soap });

    // Locked through the API…
    const edit = await f
      .patch(doc, `/api/v1/encounters/${w.encDraftId}`, { soap: { ...soap, plan: 'changed' } })
      .expect(409);
    expect(edit.body.error.message).toMatch(/amendment/);
    await f.post(doc, `/api/v1/encounters/${w.encDraftId}/sign`).expect(409);
    // …and in the database, even for the schema owner.
    await expect(
      ownerDb.encounter.update({ where: { id: w.encDraftId }, data: { soapEnc: 'tampered' } }),
    ).rejects.toThrow(/signed and cannot be changed/);
    await expect(ownerDb.encounter.delete({ where: { id: w.encDraftId } })).rejects.toThrow(
      /signed and cannot be changed/,
    );

    const amendment = await f
      .post(doc, `/api/v1/encounters/${w.encDraftId}/amend`, { reason: 'Strep result positive' })
      .expect(201);
    expect(amendment.body).toMatchObject({
      status: 'DRAFT',
      version: 2,
      amendsId: w.encDraftId,
      soap,
    });
    expect(amendment.body.versions.map((v: { version: number }) => v.version)).toEqual([1, 2]);
    await f
      .patch(doc, `/api/v1/encounters/${amendment.body.id}`, {
        soap: { ...soap, plan: 'Amoxicillin 10 days' },
      })
      .expect(200);
    await f.post(doc, `/api/v1/encounters/${amendment.body.id}/sign`).expect(201);

    // The original is byte-for-byte unchanged; only the latest version can be amended.
    const original = await f.get(doc, `/api/v1/encounters/${w.encDraftId}`).expect(200);
    expect(original.body.soap.plan).toBe('Rapid strep; fluids');
    await f
      .post(doc, `/api/v1/encounters/${w.encDraftId}/amend`, { reason: 'Second try' })
      .expect(409);
    const list = await f.get(doc, `/api/v1/patients/${w.patientA.id}/encounters`).expect(200);
    expect(list.body.find((e: { id: string }) => e.id === amendment.body.id).plan).toBe(
      'Amoxicillin 10 days',
    );
    expect(list.body.some((e: { id: string }) => e.id === w.encDraftId)).toBe(false);
  });

  it('only the author edits; admins read', async () => {
    const draft = await f
      .post(w.actors.careProvider.token, '/api/v1/encounters', { appointmentId: w.pastAppt.id })
      .expect(201);
    expect(draft.body.id).toBe(w.encSignedId);
    await f.get(w.actors.admin.token, `/api/v1/encounters/${w.encSignedId}`).expect(200);
    await f
      .patch(w.actors.admin.token, `/api/v1/encounters/${w.encSignedId}`, { soap: {} })
      .expect(403);
  });

  it('shares a visit summary the patient can read, with a PHI-free notification', async () => {
    const created = await f
      .post(w.actors.careProvider.token, '/api/v1/visit-summaries', {
        encounterId: w.encSignedId,
        content: 'Drink fluids. Return if fever > 3 days.',
        share: false,
      })
      .expect(201);
    const before = (
      await f.get(w.actors.self.token, '/api/v1/me/visit-summaries').expect(200)
    ).body.map((s: { id: string }) => s.id);
    expect(before).not.toContain(created.body.id);
    await f.get(w.actors.self.token, `/api/v1/me/visit-summaries/${created.body.id}`).expect(403);

    await f
      .post(w.actors.careProvider.token, `/api/v1/visit-summaries/${created.body.id}/share`)
      .expect(201);
    const read = await f
      .get(w.actors.self.token, `/api/v1/me/visit-summaries/${created.body.id}`)
      .expect(200);
    expect(read.body).toMatchObject({
      content: 'Drink fluids. Return if fever > 3 days.',
      provider: 'Dr Care',
    });
    expect(
      (await ownerDb.visitSummary.findUniqueOrThrow({ where: { id: created.body.id } })).readAt,
    ).not.toBeNull();
    const note = await ownerDb.outboxMessage.findFirstOrThrow({
      where: { kind: 'visitSummaryShared' },
    });
    expect(note.body).toBe(TEMPLATES.visitSummaryShared.body);
  });

  it('orders a follow-up that lands on the recall list', async () => {
    const res = await f
      .post(w.actors.careProvider.token, '/api/v1/recalls', {
        patientId: w.patientA.id,
        dueInMonths: 3,
        note: 'Recheck throat',
      })
      .expect(201);
    const list = await f.get(w.actors.frontDesk.token, '/api/v1/recalls').expect(200);
    expect(list.body.find((r: { id: string }) => r.id === res.body.id)).toMatchObject({
      note: 'Recheck throat',
      overdue: false,
    });
    await f
      .patch(w.actors.frontDesk.token, `/api/v1/recalls/${res.body.id}`, { done: true })
      .expect(200);
    const done = await f.get(w.actors.frontDesk.token, '/api/v1/recalls?status=done').expect(200);
    expect(done.body.some((r: { id: string }) => r.id === res.body.id)).toBe(true);
  });
});

describe('messaging', () => {
  it('threads, read receipts, attachments, and notifications that never contain the message', async () => {
    const created = await f
      .post(w.actors.self.token, '/api/v1/threads', {
        subject: 'Rash on my arm',
        body: 'It started after the new medication',
        attachmentDocId: w.docs.idOwn,
      })
      .expect(201);
    const threadId = created.body.id;
    expect(created.body.messages[0]).toMatchObject({
      body: 'It started after the new medication',
      mine: true,
      readAt: null,
      attachment: { id: w.docs.idOwn },
    });

    const deskNote = await ownerDb.outboxMessage.findFirstOrThrow({
      where: { kind: 'newPatientMessage' },
      orderBy: { createdAt: 'desc' },
    });
    expect(deskNote.body).not.toMatch(/Rash|medication|Ada/);

    const deskList = await f.get(w.actors.frontDesk.token, '/api/v1/threads').expect(200);
    expect(deskList.body.find((t: { id: string }) => t.id === threadId)).toMatchObject({
      unread: 1,
      subject: 'Rash on my arm',
    });
    await f.get(w.actors.frontDesk.token, `/api/v1/threads/${threadId}`).expect(200);
    const seen = await f.get(w.actors.self.token, `/api/v1/threads/${threadId}`).expect(200);
    expect(seen.body.messages[0].readAt).not.toBeNull(); // read receipt

    await f
      .post(w.actors.careProvider.token, `/api/v1/threads/${threadId}/messages`, {
        body: 'Please stop it and send a photo',
        attachmentDocId: w.docs.clinicalHidden,
      })
      .expect(201);
    expect(
      (await ownerDb.document.findUniqueOrThrow({ where: { id: w.docs.clinicalHidden } }))
        .sharedWithPatient,
    ).toBe(true);
    const patientNote = await ownerDb.outboxMessage.findFirstOrThrow({
      where: { kind: 'newMessage' },
      orderBy: { createdAt: 'desc' },
    });
    expect(patientNote.body).toBe(TEMPLATES.newMessage.body);
    expect(
      (await f.get(w.actors.self.token, '/api/v1/threads').expect(200)).body.find(
        (t: { id: string }) => t.id === threadId,
      ).unread,
    ).toBe(1);

    // Another patient's document can't be attached.
    const otherDoc = await ownerDb.document.create({
      data: {
        id: crypto.randomUUID(),
        patientId: w.patientB.id,
        uploadedById: w.actors.otherPatient.user.id,
        category: 'ID',
        fileNameEnc: 'x',
        fileKey: `k-${Date.now()}`,
        mime: 'application/pdf',
        size: 1,
        sha256: 'x',
        scanStatus: 'CLEAN',
      },
    });
    await f
      .post(w.actors.frontDesk.token, `/api/v1/threads/${threadId}/messages`, {
        body: 'see attached',
        attachmentDocId: otherDoc.id,
      })
      .expect(400);
  });

  it('every notification template is PHI-free: no placeholders, only "log in"', () => {
    for (const t of Object.values(TEMPLATES)) {
      expect(t.body).not.toMatch(/\$\{|\{\{|%s/);
      expect(t.subject).not.toMatch(/\$\{|\{\{|%s/);
    }
  });
});

describe('automations', () => {
  it('sends 48 h / 2 h reminders, intake nudges, no-show follow-ups and recall notices exactly once', async () => {
    // The worker's job, built from the API's own providers.
    const automations = new AutomationsService(
      f.app.get(PrismaService),
      f.app.get(SettingsService),
      f.app.get(NotifyService),
    );
    await ownerDb.reminderLog.deleteMany();
    const p = await f.patient();
    const now = new Date();
    const in47h = await f.appointment(
      p.patient.id,
      w.otherProvider.id,
      w.service.id,
      new Date(now.getTime() + 47 * HOUR),
    );
    const in90m = await f.appointment(
      p.patient.id,
      w.otherProvider.id,
      w.service.id,
      new Date(now.getTime() + 1.5 * HOUR),
    );
    await ownerDb.appointment.updateMany({
      where: { id: { in: [in47h.id, in90m.id] } },
      data: { createdAt: new Date(now.getTime() - 5 * 86_400_000) },
    });
    const late = await f.appointment(
      p.patient.id,
      w.otherProvider.id,
      w.service.id,
      new Date(now.getTime() + 30 * HOUR),
    ); // booked < 48 h ahead: no 48 h reminder
    const missed = await f.appointment(
      p.patient.id,
      w.otherProvider.id,
      w.service.id,
      new Date(now.getTime() - 3 * HOUR),
      { status: 'NO_SHOW' },
    );
    await ownerDb.recallTask.create({
      data: {
        id: crypto.randomUUID(),
        patientId: p.patient.id,
        providerId: w.otherProvider.id,
        dueDate: new Date('2020-01-01T00:00:00Z'),
        noteEnc: f.crypto.encrypt('RecallTask', 'note', crypto.randomUUID(), 'x'),
      },
    });
    await ownerDb.intakeFormTemplate.create({
      data: {
        id: crypto.randomUUID(),
        key: `auto-${Date.now()}`,
        name: 'Consent',
        version: 1,
        schema: { fields: [{ id: 'ok', type: 'checkbox', label: 'OK', required: true }] },
      },
    });

    const first = await automations.run(now);
    const keys = (await ownerDb.reminderLog.findMany()).map((r) => r.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        `appt:${in47h.id}:48h`,
        `appt:${in90m.id}:2h`,
        `appt:${in90m.id}:48h`,
        `appt:${missed.id}:noshow`,
        `appt:${in90m.id}:intake`,
      ]),
    );
    expect(keys).not.toContain(`appt:${late.id}:48h`);
    expect(first.reminders).toBeGreaterThanOrEqual(3);
    expect(first.noShowFollowUps).toBeGreaterThanOrEqual(1);
    expect(first.recallNotices).toBeGreaterThanOrEqual(1);
    expect(first.intakeReminders).toBeGreaterThanOrEqual(1);

    // Two workers ticking at once still send each message once.
    const [a, b] = await Promise.all([automations.run(now), automations.run(now)]);
    expect(
      Object.values(a).reduce((x, y) => x + y, 0) + Object.values(b).reduce((x, y) => x + y, 0),
    ).toBe(0);
    const reminders = await ownerDb.outboxMessage.findMany({
      where: { kind: 'appointmentReminder' },
    });
    expect(reminders.every((r) => r.body === TEMPLATES.appointmentReminder.body)).toBe(true);
  });
});

describe('telehealth', () => {
  it('opens the room 10 minutes before the start, for the patient and the provider only', async () => {
    const appt = await f.appointment(
      w.patientA.id,
      w.careProvider.id,
      w.service.id,
      new Date(Date.now() + 30 * 60_000),
      { mode: 'TELEHEALTH' },
    );
    const early = await f
      .post(w.actors.self.token, `/api/v1/appointments/${appt.id}/video-room`)
      .expect(422);
    expect(early.body.error.details.opensAt).toBeDefined();
    await ownerDb.appointment.update({
      where: { id: appt.id },
      data: {
        startsAt: new Date(Date.now() + 5 * 60_000),
        endsAt: new Date(Date.now() + 35 * 60_000),
        blockedUntil: new Date(Date.now() + 35 * 60_000),
      },
    });

    const patient = await f
      .post(w.actors.self.token, `/api/v1/appointments/${appt.id}/video-room`)
      .expect(200);
    expect(patient.body).toMatchObject({
      provider: 'mock',
      role: 'patient',
      patientPresent: true,
      providerPresent: false,
    });
    expect(patient.body.roomUrl).toContain(`/portal/visit/${appt.id}`);
    const doc = await f
      .post(w.actors.careProvider.token, `/api/v1/appointments/${appt.id}/video-room`)
      .expect(200);
    expect(doc.body).toMatchObject({
      role: 'provider',
      patientPresent: true,
      providerPresent: true,
      roomUrl: patient.body.roomUrl,
    });
    await f
      .post(w.actors.frontDesk.token, `/api/v1/appointments/${appt.id}/video-room`)
      .expect(403);
    const beat = await f
      .post(w.actors.self.token, `/api/v1/appointments/${appt.id}/video-presence`)
      .set('x-background', '1')
      .expect(200);
    expect(beat.body.providerPresent).toBe(true);
  });
});

describe('privacy', () => {
  it('shows the patient who accessed their record, excluding their own activity', async () => {
    await f.get(w.actors.frontDesk.token, `/api/v1/patients/${w.patientA.id}`).expect(200);
    const history = await f.get(w.actors.self.token, '/api/v1/me/access-history').expect(200);
    expect(history.body.length).toBeGreaterThan(0);
    expect(
      history.body.some(
        (e: { actorName: string; actorRole: string; resource: string }) =>
          e.actorName === 'Fran Desk' && e.actorRole === 'FRONT_DESK' && e.resource === 'Patient',
      ),
    ).toBe(true);
    expect(
      history.body.some((e: { actorName: string }) => e.actorName === w.actors.self.user.name),
    ).toBe(false);
  });

  it('exports the full record as a ZIP with record.json, documents and summary PDFs', async () => {
    const res = await f.post(w.actors.self.token, '/api/v1/me/export').expect(200);
    expect(new URL(res.body.url).searchParams.get('X-Amz-Expires')).toBe('300');
    const zip = await JSZip.loadAsync(Buffer.from(await (await fetch(res.body.url)).arrayBuffer()));
    const names = Object.keys(zip.files);
    expect(names).toContain('record.json');
    expect(names.some((n) => n.startsWith('documents/') && n.endsWith('.pdf'))).toBe(true);
    expect(names.some((n) => n.startsWith('visit-summaries/') && n.endsWith('.pdf'))).toBe(true);
    const record = JSON.parse(await zip.file('record.json')!.async('string'));
    expect(record.profile).toMatchObject({ id: w.patientA.id, dob: '1985-12-10' });
    expect(record.visitSummaries.length).toBeGreaterThan(0);
    expect(record.accessHistory.length).toBeGreaterThan(0);
    const pdf = await zip
      .file(names.find((n) => n.startsWith('visit-summaries/') && n.endsWith('.pdf'))!)!
      .async('nodebuffer');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(
      await ownerDb.auditEvent.count({ where: { patientId: w.patientA.id, action: 'EXPORT' } }),
    ).toBe(1);
  });

  it('deletes an account only after admin approval; the record is retained', async () => {
    const p = await f.patient();
    const token = await f.tokenFor(p.user!);
    const future = await f.appointment(
      p.patient.id,
      w.otherProvider.id,
      w.service.id,
      new Date(Date.now() + 9 * 86_400_000),
    );
    const req = await f
      .post(token, '/api/v1/me/deletion-request', { reason: 'Moving away' })
      .expect(201);
    await f.post(token, '/api/v1/me/deletion-request', {}).expect(409);
    await f.get(token, '/api/v1/me/profile').expect(200); // still active while pending

    const pending = await f
      .get(w.actors.admin.token, '/api/v1/admin/deletion-requests')
      .expect(200);
    expect(pending.body.find((r: { id: string }) => r.id === req.body.id)).toMatchObject({
      reason: 'Moving away',
      status: 'PENDING',
    });
    await f
      .post(w.actors.admin.token, `/api/v1/admin/deletion-requests/${req.body.id}/decision`, {
        approve: true,
        note: 'Verified by phone',
      })
      .expect(200);

    await f.get(token, '/api/v1/me/profile').expect(401);
    const email = await f.crypto.decrypt('User', 'email', p.user!.id, p.user!.emailEnc);
    await request(f.server)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(401);
    expect((await ownerDb.appointment.findUniqueOrThrow({ where: { id: future.id } })).status).toBe(
      'CANCELLED',
    );
    expect(await ownerDb.patient.findUnique({ where: { id: p.patient.id } })).not.toBeNull();
  });
});

describe('admin', () => {
  it('invites staff who must enrol in MFA on first sign-in', async () => {
    const email = `new.nurse.${Date.now()}@clinicdesk.test`;
    await f
      .post(w.actors.admin.token, '/api/v1/admin/staff/invite', {
        email,
        name: 'Nina Nurse',
        role: 'PROVIDER',
        specialty: 'Pediatrics',
      })
      .expect(201);
    const msg = await ownerDb.outboxMessage.findFirstOrThrow({
      where: { kind: 'staffInvite', toBlindIdx: f.crypto.blindIndex('email', email) },
    });
    const token = new URL(msg.link!).searchParams.get('token');
    await request(f.server)
      .post('/api/v1/auth/invite/accept')
      .send({ token, password: 'Nurse-pass-77' })
      .expect(200);
    const login = await request(f.server)
      .post('/api/v1/auth/login')
      .send({ email, password: 'Nurse-pass-77' })
      .expect(200);
    expect(login.body.mfa).toBe('setup');
    const setup = await request(f.server)
      .post('/api/v1/auth/mfa/setup')
      .send({ mfaToken: login.body.mfaToken })
      .expect(200);
    const session = await request(f.server)
      .post('/api/v1/auth/mfa/enable')
      .send({ mfaToken: login.body.mfaToken, code: totpNow(setup.body.secret) })
      .expect(200);
    expect(session.body.user).toMatchObject({
      role: 'PROVIDER',
      mfaEnabled: true,
      providerId: expect.any(String),
    });
    const providers = await request(f.server).get('/api/v1/providers').expect(200);
    expect(
      providers.body.find((p: { displayName: string }) => p.displayName === 'Nina Nurse'),
    ).toMatchObject({ specialty: 'Pediatrics' });
  });

  it('deactivating or resetting MFA ends the member’s sessions at once', async () => {
    const desk = await f.user('FRONT_DESK', { mfaSecret: 'JBSWY3DPEHPK3PXPADMINTESTSECRET2' });
    const token = await f.tokenFor(desk);
    await f.get(token, '/api/v1/auth/me').expect(200);
    await f
      .patch(w.actors.admin.token, `/api/v1/admin/staff/${desk.id}`, { resetMfa: true })
      .expect(200);
    await f.get(token, '/api/v1/auth/me').expect(401);
    const staff = await f.get(w.actors.admin.token, '/api/v1/admin/staff').expect(200);
    expect(staff.body.staff.find((s: { id: string }) => s.id === desk.id)).toMatchObject({
      mfaEnabled: false,
      active: true,
    });
    await f
      .patch(w.actors.admin.token, `/api/v1/admin/staff/${w.actors.admin.user.id}`, {
        active: false,
      })
      .expect(400);
  });

  it('computes analytics from the data', async () => {
    const res = await f.get(w.actors.admin.token, '/api/v1/admin/analytics?days=30').expect(200);
    expect(res.body).toMatchObject({
      days: 30,
      noShowRate: expect.any(Number),
      modeSplit: { inPerson: expect.any(Number), telehealth: expect.any(Number) },
      intakeCompletionRate: expect.any(Number),
      messageResponse: { replies: expect.any(Number) },
    });
    expect(res.body.totals.appointments).toBeGreaterThan(0);
    expect(
      res.body.utilization.find((u: { providerId: string }) => u.providerId === w.careProvider.id)
        .availableMinutes,
    ).toBeGreaterThan(0);
    expect(res.body.messageResponse.replies).toBeGreaterThan(0);
  });

  it('updates policies and working hours', async () => {
    const admin = w.actors.admin.token;
    const policies = (await f.get(admin, '/api/v1/settings/policies').expect(200)).body;
    await f
      .put(admin, '/api/v1/admin/settings/policies', { ...policies, cancellationWindowHours: 12 })
      .expect(200);
    expect(
      (await f.get(w.actors.self.token, '/api/v1/settings/policies').expect(200)).body
        .cancellationWindowHours,
    ).toBe(12);
    await f.put(admin, '/api/v1/admin/settings/policies', policies).expect(200);
    const bad = await f
      .put(admin, `/api/v1/admin/providers/${w.careProvider.id}/hours`, {
        days: [
          { weekday: 1, start: '09:00', end: '17:00', breakStart: '18:00', breakEnd: '19:00' },
        ],
      })
      .expect(400);
    expect(JSON.stringify(bad.body)).toContain('Break must sit inside');
    const ok = await f
      .put(admin, `/api/v1/admin/providers/${w.careProvider.id}/hours`, {
        days: [1, 2, 3, 4, 5].map((weekday) => ({
          weekday,
          start: '08:00',
          end: '16:00',
          breakStart: '12:00',
          breakEnd: '12:30',
        })),
      })
      .expect(200);
    expect(ok.body).toHaveLength(5);
  });
});

// Last, so it covers every notification the other tests triggered.
describe('notifications', () => {
  it('no stored notification mentions a patient name, DOB or clinical content', async () => {
    const all = await ownerDb.outboxMessage.findMany();
    expect(all.length).toBeGreaterThan(10);
    for (const m of all) {
      expect(`${m.subject} ${m.body}`).not.toMatch(/Ada|Lovelace|Ben|1985|Pharyngitis|Rash|Refill/);
    }
  });
});
