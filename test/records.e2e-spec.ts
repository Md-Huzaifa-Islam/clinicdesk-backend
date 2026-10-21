import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { ENCRYPTED_FIELDS } from '../src/crypto/fields';
import { redactPaths } from '../src/logging';
import { StorageService } from '../src/storage/storage.service';
import { ownerDb, resetDb } from './db';
import { Fixtures, nextWeekdayAt } from './fixtures';
import { closeApp, getApp } from './http';
import { buildWorld, PDF, type World } from './world';

let f: Fixtures;
let w: World;

beforeAll(async () => {
  await resetDb();
  f = new Fixtures(await getApp());
  w = await buildWorld(f);
});
afterAll(closeApp);

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

describe('encryption at rest', () => {
  it('stores every registered sensitive column as ciphertext, readable only through the API', async () => {
    const self = w.actors.self.token;
    const secrets = {
      phone: '555-777-1212',
      street: '742 Evergreen Terrace',
      member: 'MEMBER-XYZ-98765',
      message: 'My rash is getting worse',
    };
    await f
      .patch(self, '/api/v1/me/profile', {
        phone: secrets.phone,
        address: { line1: secrets.street, city: 'Springfield', state: 'OR', zip: '97403' },
        insurance: { carrier: 'Acme', memberId: secrets.member },
        emergencyContact: { name: 'Marge', relationship: 'Spouse', phone: '555-000-1111' },
      })
      .expect(200);
    await f
      .post(self, `/api/v1/threads/${w.threadId}/messages`, { body: secrets.message })
      .expect(201);

    const profile = await f.get(self, '/api/v1/me/profile').expect(200);
    expect(profile.body).toMatchObject({
      phone: secrets.phone,
      address: { line1: secrets.street },
      insurance: { memberId: secrets.member },
    });

    // Raw SQL as the schema owner: every registered column is v1 ciphertext, never plaintext.
    for (const { table, fields } of Object.values(ENCRYPTED_FIELDS)) {
      for (const column of Object.values(fields)) {
        const rows = await ownerDb.$queryRawUnsafe<{ v: string }[]>(
          `SELECT "${column}" AS v FROM "${table}" WHERE "${column}" IS NOT NULL`,
        );
        for (const { v } of rows) {
          expect(v).toMatch(/^v1\.dk_[a-z0-9]+\.[\w-]+\.[\w-]+\.[\w-]+$/);
          for (const s of [...Object.values(secrets), '1985-12-10', 'Viral URI', 'Refill question'])
            expect(v).not.toContain(s);
        }
      }
    }
    const raw = await ownerDb.$queryRawUnsafe<Record<string, string>[]>(
      `SELECT * FROM patients WHERE id = '${w.patientA.id}'`,
    );
    expect(JSON.stringify(raw)).not.toMatch(/555-777-1212|Evergreen|MEMBER-XYZ|1985-12-10/);
  });

  it('a ciphertext moved to another row does not decrypt (AAD)', async () => {
    const a = await ownerDb.patient.findUniqueOrThrow({ where: { id: w.patientA.id } });
    await ownerDb.patient.update({ where: { id: w.patientB.id }, data: { dobEnc: a.dobEnc } });
    const res = await f.get(w.actors.otherPatient.token, '/api/v1/me/profile');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('1985');
    await ownerDb.patient.update({
      where: { id: w.patientB.id },
      data: { dobEnc: f.crypto.encrypt('Patient', 'dob', w.patientB.id, '1980-04-12') },
    });
  });

  it('finds patients by blind index: email, phone (any format) and DOB, plus name prefix', async () => {
    const desk = w.actors.frontDesk.token;
    const email = await f.crypto.decrypt(
      'User',
      'email',
      w.actors.self.user.id,
      w.actors.self.user.emailEnc,
    );
    const find = async (q: string) =>
      (await f.get(desk, `/api/v1/patients?q=${encodeURIComponent(q)}`).expect(200)).body.map(
        (p: { id: string }) => p.id,
      );
    expect(await find(email.toUpperCase())).toEqual([w.patientA.id]);
    expect(await find('(555) 777-1212')).toEqual([w.patientA.id]);
    expect(await find('+1 555 777 1212')).toEqual([w.patientA.id]);
    expect(await find(`${w.patientA.lastName.slice(0, 5)} 12/10/1985`)).toEqual([w.patientA.id]);
    expect(await find('1985-12-11')).toEqual([]);
    const hit = (
      await f.get(desk, `/api/v1/patients?q=${encodeURIComponent('1985-12-10')}`).expect(200)
    ).body[0];
    expect(hit).toMatchObject({ dob: '1985-12-10', phoneLast4: '1212' });
  });

  it('redacts every encrypted field name from logs', () => {
    const paths = redactPaths();
    for (const { fields } of Object.values(ENCRYPTED_FIELDS)) {
      for (const name of Object.keys(fields)) expect(paths).toContain(`*.${name}`);
    }
    expect(paths).toContain('req.headers.authorization');
  });
});

describe('documents', () => {
  const upload = (token: string, path: string, buf: Buffer, name: string, category = 'LAB') =>
    request(f.server)
      .post(`/api/v1${path}`)
      .set('authorization', `Bearer ${token}`)
      .field('category', category)
      .attach('file', buf, { filename: name, contentType: 'application/pdf' });

  it('stores uploads with server-side encryption and issues 5-minute URLs that work', async () => {
    const res = await upload(
      w.actors.careProvider.token,
      `/patients/${w.patientA.id}/documents`,
      PDF,
      'cbc-results.pdf',
    ).expect(201);
    expect(res.body).toMatchObject({
      category: 'LAB',
      mime: 'application/pdf',
      scanStatus: 'CLEAN',
      fileName: 'cbc-results.pdf',
    });
    const doc = await ownerDb.document.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(await f.app.get(StorageService).encryptionOf(doc.fileKey)).toBe('AES256');

    const url = await f
      .get(w.actors.careProvider.token, `/api/v1/documents/${doc.id}/url`)
      .expect(200);
    const signed = new URL(url.body.url);
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(new Date(url.body.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(300_000);
    const download = await fetch(url.body.url);
    expect(download.status).toBe(200);
    expect(Buffer.from(await download.arrayBuffer()).equals(PDF)).toBe(true);
  });

  it('checks real file type, size and malware', async () => {
    const token = w.actors.self.token;
    const fake = await upload(
      token,
      '/me/documents',
      Buffer.from('not really a pdf'),
      'x.pdf',
      'ID',
    ).expect(400);
    expect(fake.body.error.code).toBe('FILE_REJECTED');
    const big = Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]);
    const tooBig = await upload(token, '/me/documents', big, 'big.pdf', 'ID').expect(413);
    expect(tooBig.body.error.code).toBe('FILE_REJECTED');

    const infected = await upload(
      token,
      '/me/documents',
      Buffer.concat([PDF, Buffer.from(EICAR)]),
      'invoice.pdf',
      'ID',
    ).expect(422);
    expect(infected.body.error).toMatchObject({
      code: 'FILE_REJECTED',
      details: { scan: expect.stringContaining('Eicar') },
    });
    const quarantined = await ownerDb.document.findFirstOrThrow({
      where: { patientId: w.patientA.id, scanStatus: 'INFECTED' },
    });
    expect(quarantined.fileKey).toMatch(/^quarantine\//);
    await expect(f.app.get(StorageService).encryptionOf(quarantined.fileKey)).rejects.toThrow();
    const ev = await ownerDb.auditEvent.findFirstOrThrow({ where: { resourceId: quarantined.id } });
    expect(ev).toMatchObject({ outcome: 'DENIED', reason: expect.stringContaining('scanner') });
  });

  it('shows patients their own uploads and shared documents only', async () => {
    const res = await upload(
      w.actors.self.token,
      '/me/documents',
      PDF,
      'drivers-license.pdf',
      'ID',
    ).expect(201);
    expect(res.body.sharedWithPatient).toBe(false);
    const mine = (await f.get(w.actors.self.token, '/api/v1/me/documents').expect(200)).body.map(
      (d: { id: string }) => d.id,
    );
    expect(mine).toEqual(expect.arrayContaining([res.body.id, w.docs.labShared, w.docs.idOwn]));
    expect(mine).not.toContain(w.docs.clinicalHidden);

    await f
      .patch(w.actors.careProvider.token, `/api/v1/documents/${w.docs.clinicalHidden}`, {
        sharedWithPatient: true,
      })
      .expect(200);
    const after = (await f.get(w.actors.self.token, '/api/v1/me/documents').expect(200)).body.map(
      (d: { id: string }) => d.id,
    );
    expect(after).toContain(w.docs.clinicalHidden);
    expect(
      await ownerDb.outboxMessage.count({ where: { kind: 'documentShared' } }),
    ).toBeGreaterThan(0);
  });

  it('keeps clinical documents away from the front desk', async () => {
    const list = (
      await f
        .get(w.actors.frontDesk.token, `/api/v1/patients/${w.patientA.id}/documents`)
        .expect(200)
    ).body;
    expect(list.every((d: { category: string }) => !['LAB', 'CLINICAL'].includes(d.category))).toBe(
      true,
    );
  });
});

describe('intake forms', () => {
  let templateKey: string;

  it('versions templates: saving creates a new version and keeps the old one', async () => {
    const admin = w.actors.admin.token;
    const created = await f
      .post(admin, '/api/v1/intake-templates', {
        name: 'Medical history',
        appliesTo: 'ALL',
        schema: {
          fields: [
            { id: 'allergies', type: 'textarea', label: 'Allergies', required: true },
            {
              id: 'smoker',
              type: 'select',
              label: 'Do you smoke?',
              required: true,
              options: ['Yes', 'No'],
            },
            { id: 'consent', type: 'checkbox', label: 'I consent to treatment', required: true },
            { id: 'signature', type: 'signature', label: 'Signature', required: true },
          ],
        },
      })
      .expect(201);
    templateKey = created.body.key;
    expect(created.body.version).toBe(1);
    const bad = await f
      .post(admin, '/api/v1/intake-templates', {
        name: 'Bad',
        schema: { fields: [{ id: 'x', type: 'select', label: 'Pick', options: ['only'] }] },
      })
      .expect(400);
    expect(JSON.stringify(bad.body)).toContain('at least two options');
  });

  it('validates answers, stores the drawn signature as a CONSENT document, and allows updates before the visit', async () => {
    const self = w.actors.self.token;
    const forms = await f.get(self, `/api/v1/me/intake/${w.futureAppt.id}`).expect(200);
    const form = forms.body.forms.find((x: { key: string }) => x.key === templateKey);
    expect(form.submission).toBeNull();

    const missing = await f
      .post(self, '/api/v1/intake-submissions', {
        appointmentId: w.futureAppt.id,
        templateId: form.templateId,
        answers: { allergies: 'Penicillin', smoker: 'Maybe' },
      })
      .expect(400);
    expect(missing.body.error.details.fields).toMatchObject({
      smoker: expect.any(String),
      consent: 'Required',
      signature: 'Signature required',
    });

    const signaturePng = `data:image/png;base64,${PNG_1PX.toString('base64')}`;
    const ok = await f
      .post(self, '/api/v1/intake-submissions', {
        appointmentId: w.futureAppt.id,
        templateId: form.templateId,
        answers: { allergies: 'Penicillin', smoker: 'No', consent: true },
        signaturePng,
      })
      .expect(201);
    expect(ok.body).toMatchObject({ templateVersion: 1, hasSignature: true });
    const sub = await ownerDb.intakeSubmission.findUniqueOrThrow({ where: { id: ok.body.id } });
    const sig = await ownerDb.document.findUniqueOrThrow({ where: { id: sub.signatureFileId! } });
    expect(sig).toMatchObject({ category: 'CONSENT', mime: 'image/png', scanStatus: 'CLEAN' });

    // The provider sees the answers in the chart; the front desk only sees completion.
    const chart = await f
      .get(w.actors.careProvider.token, `/api/v1/patients/${w.patientA.id}/intake`)
      .expect(200);
    expect(chart.body[0]).toMatchObject({
      answers: { allergies: 'Penicillin', smoker: 'No', consent: true },
      form: { version: 1 },
    });
    const desk = await f
      .get(w.actors.frontDesk.token, `/api/v1/appointments/${w.futureAppt.id}`)
      .expect(200);
    expect(desk.body.intake.completed).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(desk.body)).not.toContain('Penicillin');

    await f
      .post(self, '/api/v1/intake-submissions', {
        appointmentId: w.futureAppt.id,
        templateId: form.templateId,
        answers: { allergies: 'Penicillin, latex', smoker: 'No', consent: true },
      })
      .expect(201);
    const again = await f.get(self, `/api/v1/me/intake/${w.futureAppt.id}`).expect(200);
    const updated = again.body.forms.find((x: { key: string }) => x.key === templateKey);
    expect(updated.submission).toMatchObject({
      answers: { allergies: 'Penicillin, latex' },
      hasSignature: true,
    });
  });

  it('answers keep pointing at the version they answered after the form changes', async () => {
    const admin = w.actors.admin.token;
    const current = await f.get(admin, `/api/v1/intake-templates/${templateKey}`).expect(200);
    const v2 = await f
      .put(admin, `/api/v1/intake-templates/${templateKey}`, {
        name: current.body.name,
        appliesTo: 'ALL',
        schema: {
          fields: [
            ...current.body.schema.fields,
            { id: 'meds', type: 'text', label: 'Medications' },
          ],
        },
      })
      .expect(200);
    expect(v2.body.version).toBe(2);
    const chart = await f
      .get(w.actors.careProvider.token, `/api/v1/patients/${w.patientA.id}/intake`)
      .expect(200);
    expect(chart.body[0].form.version).toBe(1);
    expect(chart.body[0].form.schema.fields.map((x: { id: string }) => x.id)).not.toContain('meds');
    const forms = await f
      .get(w.actors.self.token, `/api/v1/me/intake/${w.futureAppt.id}`)
      .expect(200);
    expect(forms.body.forms.find((x: { key: string }) => x.key === templateKey).version).toBe(2);
  });

  it('refuses submissions after the visit', async () => {
    const old = await f.appointment(
      w.patientA.id,
      w.careProvider.id,
      w.service.id,
      new Date(Date.now() - 3 * 86_400_000),
      { status: 'COMPLETED' },
    );
    const forms = await f.get(w.actors.self.token, `/api/v1/me/intake/${old.id}`).expect(200);
    expect(forms.body.editable).toBe(false);
    await f
      .post(w.actors.self.token, '/api/v1/intake-submissions', {
        appointmentId: old.id,
        templateId: forms.body.forms[0].templateId,
        answers: {},
      })
      .expect(422);
    void randomUUID;
    void nextWeekdayAt;
  });
});
