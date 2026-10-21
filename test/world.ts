import { randomUUID } from 'node:crypto';
import { StorageService } from '../src/storage/storage.service';
import { ownerDb } from './db';
import { Fixtures, nextWeekdayAt, type Actor } from './fixtures';

export const MFA = 'JBSWY3DPEHPK3PXPWORLDSECRET23456';

export type ActorName =
  'self' | 'otherPatient' | 'frontDesk' | 'careProvider' | 'otherProvider' | 'admin';
export const ACTORS: ActorName[] = [
  'self',
  'otherPatient',
  'frontDesk',
  'careProvider',
  'otherProvider',
  'admin',
];

/** One minimal PDF, enough for the magic-byte check. */
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

/**
 * Patient A ("self") with a full record, a second patient, and one of each staff role.
 * `careProvider` has a past appointment with A (care relationship); `otherProvider` has none.
 */
export async function buildWorld(f: Fixtures) {
  const a = await f.patient({
    firstName: 'Ada',
    lastName: `Lovelace${Date.now() % 100000}`,
    dob: '1985-12-10',
    phone: '555-201-3344',
  });
  const b = await f.patient({ firstName: 'Ben', lastName: 'Other' });
  const care = await f.provider({ name: 'Dr Care' });
  const other = await f.provider({ name: 'Dr Other' });
  const desk = await f.user('FRONT_DESK', { mfaSecret: MFA, name: 'Fran Desk' });
  const admin = await f.user('ADMIN', { mfaSecret: MFA, name: 'Alex Admin' });
  const service = await f.service([care.provider.id, other.provider.id], { name: 'Consult' });

  const pastAppt = await f.appointment(
    a.patient.id,
    care.provider.id,
    service.id,
    new Date(Date.now() - 20 * 86_400_000),
    { status: 'COMPLETED' },
  );
  const futureAppt = await f.appointment(
    a.patient.id,
    care.provider.id,
    service.id,
    nextWeekdayAt(10, 0, 5),
  );
  // Patient B sees the other provider, so that provider is "care" for B only.
  await f.appointment(
    b.patient.id,
    other.provider.id,
    service.id,
    new Date(Date.now() - 10 * 86_400_000),
    { status: 'COMPLETED' },
  );

  const encSignedId = randomUUID();
  await ownerDb.encounter.create({
    data: {
      id: encSignedId,
      appointmentId: pastAppt.id,
      providerId: care.provider.id,
      patientId: a.patient.id,
      status: 'SIGNED',
      signedAt: new Date(),
      soapEnc: f.crypto.encryptJson('Encounter', 'soap', encSignedId, {
        subjective: 'Cough',
        objective: 'Clear lungs',
        assessment: 'Viral URI',
        plan: 'Fluids',
      }),
    },
  });
  const encDraftId = randomUUID();
  await ownerDb.encounter.create({
    data: {
      id: encDraftId,
      appointmentId: futureAppt.id,
      providerId: care.provider.id,
      patientId: a.patient.id,
      soapEnc: f.crypto.encryptJson('Encounter', 'soap', encDraftId, {
        subjective: '',
        objective: '',
        assessment: '',
        plan: '',
      }),
    },
  });
  const summaryId = randomUUID();
  await ownerDb.visitSummary.create({
    data: {
      id: summaryId,
      encounterId: encSignedId,
      patientId: a.patient.id,
      contentEnc: f.crypto.encrypt('VisitSummary', 'content', summaryId, 'Rest and fluids.'),
      createdById: care.user.id,
      sharedAt: new Date(),
    },
  });

  const docs: Record<'labShared' | 'idOwn' | 'clinicalHidden', string> = {
    labShared: randomUUID(),
    idOwn: randomUUID(),
    clinicalHidden: randomUUID(),
  };
  const docRows = [
    {
      id: docs.labShared,
      category: 'LAB' as const,
      uploadedById: care.user.id,
      sharedWithPatient: true,
    },
    { id: docs.idOwn, category: 'ID' as const, uploadedById: a.user!.id, sharedWithPatient: false },
    {
      id: docs.clinicalHidden,
      category: 'CLINICAL' as const,
      uploadedById: care.user.id,
      sharedWithPatient: false,
    },
  ];
  const storage = f.app.get(StorageService);
  for (const d of docRows) {
    const fileKey = `patients/${a.patient.id}/${d.id}`;
    await storage.put(fileKey, PDF, 'application/pdf');
    await ownerDb.document.create({
      data: {
        ...d,
        patientId: a.patient.id,
        fileNameEnc: f.crypto.encrypt('Document', 'fileName', d.id, `${d.category}.pdf`),
        fileKey,
        mime: 'application/pdf',
        size: PDF.length,
        sha256: 'x',
        scanStatus: 'CLEAN',
      },
    });
  }

  const threadId = randomUUID();
  const msgId = randomUUID();
  await ownerDb.thread.create({
    data: {
      id: threadId,
      patientId: a.patient.id,
      subjectEnc: f.crypto.encrypt('Thread', 'subject', threadId, 'Refill question'),
      createdById: a.user!.id,
      lastMessageAt: new Date(),
    },
  });
  await ownerDb.messageItem.create({
    data: {
      id: msgId,
      threadId,
      senderId: a.user!.id,
      senderRole: 'PATIENT',
      senderName: 'Ada',
      bodyEnc: f.crypto.encrypt('MessageItem', 'body', msgId, 'Can I get a refill?'),
    },
  });
  const recallId = randomUUID();
  await ownerDb.recallTask.create({
    data: {
      id: recallId,
      patientId: a.patient.id,
      providerId: care.provider.id,
      dueDate: new Date('2027-01-15T00:00:00Z'),
      noteEnc: f.crypto.encrypt('RecallTask', 'note', recallId, 'Recheck BP'),
    },
  });
  const waitlistId = randomUUID();
  await ownerDb.waitlistEntry.create({
    data: { id: waitlistId, patientId: a.patient.id, serviceId: service.id, createdById: desk.id },
  });

  const actors: Record<ActorName, Actor> = {
    self: { user: a.user!, token: await f.tokenFor(a.user!), patientId: a.patient.id },
    otherPatient: { user: b.user!, token: await f.tokenFor(b.user!), patientId: b.patient.id },
    frontDesk: { user: desk, token: await f.tokenFor(desk) },
    careProvider: {
      user: care.user,
      token: await f.tokenFor(care.user),
      providerId: care.provider.id,
    },
    otherProvider: {
      user: other.user,
      token: await f.tokenFor(other.user),
      providerId: other.provider.id,
    },
    admin: { user: admin, token: await f.tokenFor(admin) },
  };

  return {
    actors,
    patientA: a.patient,
    patientB: b.patient,
    careProvider: care.provider,
    otherProvider: other.provider,
    service,
    pastAppt,
    futureAppt,
    encSignedId,
    encDraftId,
    summaryId,
    docs,
    threadId,
    recallId,
    waitlistId,
  };
}

export type World = Awaited<ReturnType<typeof buildWorld>>;
