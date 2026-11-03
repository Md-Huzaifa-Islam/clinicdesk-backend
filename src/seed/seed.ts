/**
 * Demo data for "Riverside Family Health" (spec §9). Synthetic only: Faker names, made-up
 * clinical content. Everything goes through the app's own encryption, blind indexes,
 * availability engine and hash-chained audit log, so the demo is exactly what the API
 * would have produced. Wipes the database (including the audit log) and the bucket.
 *
 *   pnpm seed            (in Docker: docker compose exec api node dist/seed/seed.js)
 */
import type { Faker } from '@faker-js/faker' with { 'resolution-mode': 'import' };
import type {
  AppointmentStatus,
  AuditAction,
  DocumentCategory,
  Prisma,
  Role,
  VisitMode,
} from '@prisma/client';
import { PrismaClient } from '@prisma/client';
import { DateTime } from 'luxon';
import { randomUUID } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { AuditService, type AuditInput } from '../audit/audit.service';
import { hashPassword } from '../auth/password';
import { loadEnv } from '../config/env';
import { createKeyProvider } from '../crypto/crypto.module';
import { CryptoService } from '../crypto/crypto.service';
import { DEMO_TOTP_SECRET } from '../dev/dev.controller';
import type { PrismaService } from '../prisma/prisma.service';
import { slotsForDay, daysBetween, type Busy } from '../scheduling/availability';
import { DEFAULT_POLICIES, type FormSchema } from '../shared';
import { StorageService } from '../storage/storage.service';
import {
  BREAK_GLASS_REASON,
  DENIED_PROBE_REASON,
  LAB_PANELS,
  MESSAGE_THREADS,
  PROVIDERS,
  SERVICES,
  SOAP,
  type ProviderKey,
} from './content';

const TZ = DEFAULT_POLICIES.timezone;
const PASSWORD = 'Demo1234!';
const PATIENTS = 120;
const PAST_APPOINTMENTS = 450;
const FUTURE_APPOINTMENTS = 150;
const PAST_DAYS = 60;
const FUTURE_DAYS = 30;
const MIN = 60_000;

// Faker 10 is ESM-only; this CommonJS build loads it in main() via a real dynamic import.
let faker: Faker;
const chance = (p: number) => faker.number.float({ min: 0, max: 1 }) < p;
const pick = <T>(xs: readonly T[]): T => xs[faker.number.int({ min: 0, max: xs.length - 1 })];
const minutes = (d: Date, m: number) => new Date(d.getTime() + m * MIN);

const TABLES = [
  'audit_events',
  'reminder_log',
  'outbox_messages',
  'deletion_requests',
  'message_items',
  'threads',
  'recall_tasks',
  'visit_summaries',
  'encounters',
  'documents',
  'intake_submissions',
  'intake_form_templates',
  'waitlist_entries',
  'break_glass_grants',
  'care_assignments',
  'appointments',
  'provider_services',
  'services',
  'provider_hours',
  'providers',
  'patients',
  'staff_invites',
  'refresh_tokens',
  'sessions',
  'password_reset_tokens',
  'email_verification_tokens',
  'users',
  'settings',
];

const TEMPLATES: {
  key: string;
  name: string;
  description: string;
  appliesTo: 'ALL' | 'TELEHEALTH';
  schema: FormSchema;
}[] = [
  {
    key: 'medical-history',
    name: 'Medical history',
    description: 'Conditions, medications and allergies. Takes about 3 minutes.',
    appliesTo: 'ALL',
    schema: {
      fields: [
        { id: 'reason', type: 'textarea', label: 'What brings you in?', required: true },
        {
          id: 'medications',
          type: 'textarea',
          label: 'Current medications and doses',
          required: false,
          help: 'Write "none" if you take none.',
        },
        { id: 'allergies', type: 'text', label: 'Allergies', required: true },
        {
          id: 'smoking',
          type: 'select',
          label: 'Do you smoke or vape?',
          required: true,
          options: ['Never', 'Former', 'Current'],
        },
        {
          id: 'last_visit',
          type: 'date',
          label: 'Date of your last physical (approximate)',
          required: false,
        },
        { id: 'pregnant', type: 'checkbox', label: 'I am or may be pregnant', required: false },
      ],
    },
  },
  {
    key: 'consent-to-treat',
    name: 'Consent to treatment',
    description: 'Required once per visit. Please read and sign.',
    appliesTo: 'ALL',
    schema: {
      fields: [
        {
          id: 'consent',
          type: 'checkbox',
          label: 'I consent to examination and treatment by Riverside Family Health.',
          required: true,
        },
        {
          id: 'privacy',
          type: 'checkbox',
          label: 'I received the Notice of Privacy Practices.',
          required: true,
        },
        { id: 'signature', type: 'signature', label: 'Signature', required: true },
      ],
    },
  },
  {
    key: 'telehealth-consent',
    name: 'Telehealth consent',
    description: 'For video visits only.',
    appliesTo: 'TELEHEALTH',
    schema: {
      fields: [
        {
          id: 'location',
          type: 'text',
          label: 'Where will you be during the visit (state)?',
          required: true,
        },
        {
          id: 'private',
          type: 'checkbox',
          label: 'I will be in a private place for the call.',
          required: true,
        },
        { id: 'signature', type: 'signature', label: 'Signature', required: true },
      ],
    },
  },
];

/** A signature-looking stroke as a PNG (drawn with pdf-lib is overkill; this is a tiny valid PNG). */
const SIGNATURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAQCAYAAABAfUpqAAAAOUlEQVR42u3QMQ0AAAgDIJfc6FrDAxL8hAqkTY2pcNkECBAgQIAAAQIECBAgQIAAAQIECBAgQIAAgQ8c6zw5+Ho8AQAAAABJRU5ErkJggg==',
  'base64',
);

async function labPdf(
  patientName: string,
  dob: string,
  panel: (typeof LAB_PANELS)[number],
  date: Date,
) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([612, 792]);
  page.drawRectangle({ x: 0, y: 742, width: 612, height: 50, color: rgb(0.12, 0.42, 0.55) });
  page.drawText('Riverside Family Health — Laboratory report', {
    x: 40,
    y: 760,
    size: 14,
    font: bold,
    color: rgb(1, 1, 1),
  });
  page.drawText(
    `Patient: ${patientName}    DOB: ${dob}    Collected: ${date.toISOString().slice(0, 10)}`,
    { x: 40, y: 712, size: 10, font },
  );
  page.drawText(panel.name, { x: 40, y: 680, size: 13, font: bold });
  page.drawText('Test', { x: 40, y: 655, size: 10, font: bold });
  page.drawText('Result', { x: 280, y: 655, size: 10, font: bold });
  page.drawText('Reference', { x: 420, y: 655, size: 10, font: bold });
  panel.rows.forEach(([test, result, ref], i) => {
    const y = 635 - i * 20;
    page.drawText(test, { x: 40, y, size: 10, font });
    page.drawText(result, { x: 280, y, size: 10, font });
    page.drawText(ref, { x: 420, y, size: 10, font });
  });
  page.drawText('SYNTHETIC DEMO DATA — not a real patient or result.', {
    x: 40,
    y: 60,
    size: 8,
    font,
    color: rgb(0.5, 0.5, 0.5),
  });
  return Buffer.from(await pdf.save());
}

async function cardPdf(title: string, lines: string[]) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([340, 214]);
  page.drawRectangle({
    x: 8,
    y: 8,
    width: 324,
    height: 198,
    borderColor: rgb(0.2, 0.4, 0.6),
    borderWidth: 2,
  });
  page.drawText(title, { x: 20, y: 180, size: 13, font: bold });
  lines.forEach((l, i) => page.drawText(l, { x: 20, y: 150 - i * 18, size: 10, font }));
  page.drawText('SYNTHETIC DEMO DATA', { x: 20, y: 20, size: 7, font, color: rgb(0.5, 0.5, 0.5) });
  return Buffer.from(await pdf.save());
}

async function main() {
  const started = Date.now();
  ({ faker } = await import('@faker-js/faker'));
  faker.seed(20261021);
  const env = loadEnv();
  if (env.appMode === 'production') {
    // The seed truncates every table, the audit log included. Never against real data.
    throw new Error('Refusing to seed in APP_MODE=production: the seed deletes all data.');
  }
  const prisma = new PrismaClient({
    datasources: { db: { url: env.DATABASE_MIGRATION_URL ?? env.DATABASE_URL } },
  });
  const db = prisma as unknown as PrismaService;

  // ---------- reset (triggers protect the audit log and signed notes, so bypass them) ----------
  await prisma.$transaction([
    prisma.$executeRawUnsafe('SET LOCAL session_replication_role = replica'),
    prisma.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`),
  ]);
  const crypto = new CryptoService(db, createKeyProvider(env), env);
  await crypto.loadKeys();
  const audit = new AuditService(db);
  const storage = new StorageService(env);
  await storage.onModuleInit();
  await storage.removePrefix('patients/');
  await storage.removePrefix('exports/');

  const now = new Date();
  const passwordHash = await hashPassword(PASSWORD);
  const events: AuditInput[] = [];
  const ev = (e: AuditInput) => events.push(e);

  await prisma.setting.create({
    data: { key: 'policies', value: DEFAULT_POLICIES as unknown as Prisma.InputJsonValue },
  });

  // ---------- staff ----------
  async function staffUser(role: Role, name: string, email: string) {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        emailBlindIdx: crypto.blindIndex('email', email),
        emailEnc: crypto.encrypt('User', 'email', id, email),
        name,
        passwordHash,
        role,
        emailVerifiedAt: minutes(now, -200 * 24 * 60),
        mfaEnabled: true,
        mfaSecretEnc: crypto.encrypt('User', 'mfaSecret', id, DEMO_TOTP_SECRET),
        lastActiveAt: minutes(now, -faker.number.int({ min: 5, max: 600 })),
      },
    });
    return { id, name, role };
  }
  const admin = await staffUser('ADMIN', 'Alex Morgan', 'admin@clinicdesk.dev');
  const desks = [
    await staffUser('FRONT_DESK', 'Fran Miller', 'frontdesk@clinicdesk.dev'),
    await staffUser('FRONT_DESK', 'Tom Reyes', 'frontdesk2@clinicdesk.dev'),
  ];
  const providers = new Map<
    ProviderKey,
    { id: string; userId: string; name: string; days: readonly number[] }
  >();
  for (const p of PROVIDERS) {
    const u = await staffUser('PROVIDER', p.name, p.email);
    const id = randomUUID();
    await prisma.provider.create({
      data: {
        id,
        userId: u.id,
        displayName: p.name,
        specialty: p.specialty,
        bio: p.bio,
        color: p.color,
      },
    });
    await prisma.providerHours.createMany({
      data: p.days.map((weekday) => ({
        providerId: id,
        weekday,
        start: p.start,
        end: p.end,
        breakStart: p.breakStart,
        breakEnd: p.breakEnd,
      })),
    });
    providers.set(p.key, { id, userId: u.id, name: p.name, days: p.days });
  }
  const providerByUser = new Map([...providers.values()].map((p) => [p.id, p]));
  const hoursByProvider = new Map<
    string,
    Awaited<ReturnType<typeof prisma.providerHours.findMany>>
  >();
  for (const p of providers.values())
    hoursByProvider.set(p.id, await prisma.providerHours.findMany({ where: { providerId: p.id } }));

  // ---------- services & intake templates ----------
  const services = new Map<
    string,
    {
      id: string;
      durationMin: number;
      bufferMin: number;
      mode: 'IN_PERSON' | 'TELEHEALTH' | 'BOTH';
      providers: ProviderKey[];
      key: string;
      weight: number;
      name: string;
    }
  >();
  for (const s of SERVICES) {
    const id = randomUUID();
    await prisma.service.create({
      data: {
        id,
        name: s.name,
        description: s.description,
        durationMin: s.durationMin,
        bufferMin: s.bufferMin,
        mode: s.mode,
      },
    });
    await prisma.providerService.createMany({
      data: s.providers.map((k) => ({ providerId: providers.get(k)!.id, serviceId: id })),
    });
    services.set(s.key, { ...s, id });
  }
  const templates = new Map<
    string,
    { id: string; key: string; appliesTo: 'ALL' | 'TELEHEALTH'; version: number }
  >();
  for (const t of TEMPLATES) {
    const id = randomUUID();
    await prisma.intakeFormTemplate.create({
      data: {
        id,
        key: t.key,
        name: t.name,
        description: t.description,
        appliesTo: t.appliesTo,
        version: 1,
        schema: t.schema as unknown as Prisma.InputJsonValue,
        createdById: admin.id,
        createdAt: minutes(now, -120 * 24 * 60),
      },
    });
    templates.set(t.key, { id, key: t.key, appliesTo: t.appliesTo, version: 1 });
  }

  // ---------- patients ----------
  interface SeedPatient {
    id: string;
    userId: string;
    name: string;
    dob: string;
    child: boolean;
    busy: Busy[];
    providers: Set<string>;
  }
  const patients: SeedPatient[] = [];
  async function createPatient(opts: {
    first: string;
    last: string;
    email: string;
    dob: string;
    phone: string;
    child?: boolean;
    createdAt: Date;
  }) {
    const userId = randomUUID();
    const id = randomUUID();
    const name = `${opts.first} ${opts.last}`;
    await prisma.user.create({
      data: {
        id: userId,
        emailBlindIdx: crypto.blindIndex('email', opts.email),
        emailEnc: crypto.encrypt('User', 'email', userId, opts.email),
        name,
        passwordHash,
        role: 'PATIENT',
        emailVerifiedAt: opts.createdAt,
        createdAt: opts.createdAt,
      },
    });
    const state = 'NY';
    await prisma.patient.create({
      data: {
        id,
        userId,
        firstName: opts.first,
        lastName: opts.last,
        dobEnc: crypto.encrypt('Patient', 'dob', id, opts.dob),
        dobBlindIdx: crypto.blindIndex('dob', opts.dob),
        phoneEnc: crypto.encrypt('Patient', 'phone', id, opts.phone),
        phoneBlindIdx: crypto.blindIndex('phone', opts.phone),
        addressEnc: crypto.encryptJson('Patient', 'address', id, {
          line1: faker.location.streetAddress(),
          city: faker.helpers.arrayElement([
            'Riverside',
            'Millbrook',
            'Cold Spring',
            'Beacon',
            'Fishkill',
          ]),
          state,
          zip: faker.location.zipCode('12###'),
        }),
        insuranceEnc: crypto.encryptJson('Patient', 'insurance', id, {
          carrier: pick([
            'Acme Health',
            'Blue River PPO',
            'Hudson Valley HMO',
            'Medicare',
            'Empire Plan',
          ]),
          memberId: faker.string.alphanumeric({ length: 10, casing: 'upper' }),
          groupNumber: faker.string.numeric(6),
        }),
        emergencyContactEnc: crypto.encryptJson('Patient', 'emergencyContact', id, {
          name: faker.person.fullName(),
          relationship: pick(['Spouse', 'Parent', 'Sibling', 'Friend', 'Partner']),
          phone: `555-${faker.string.numeric(3)}-${faker.string.numeric(4)}`,
        }),
        createdAt: opts.createdAt,
      },
    });
    const p: SeedPatient = {
      id,
      userId,
      name,
      dob: opts.dob,
      child: opts.child ?? false,
      busy: [],
      providers: new Set(),
    };
    patients.push(p);
    ev({
      actorId: userId,
      actorRole: 'PATIENT',
      actorName: name,
      patientId: id,
      resource: 'Patient',
      resourceId: id,
      action: 'CREATE',
      fields: ['name', 'dob', 'email', 'phone'],
      at: opts.createdAt,
      ip: '203.0.113.10',
    });
    return p;
  }
  const demo = await createPatient({
    first: 'Jordan',
    last: 'Rivera',
    email: 'patient@clinicdesk.dev',
    dob: '1988-06-14',
    phone: '555-014-2288',
    createdAt: minutes(now, -150 * 24 * 60),
  });
  for (let i = 1; i < PATIENTS; i++) {
    const child = i % 6 === 0;
    const first = faker.person.firstName();
    const last = faker.person.lastName();
    const dob = DateTime.fromJSDate(
      child
        ? faker.date.birthdate({ min: 1, max: 15, mode: 'age' })
        : faker.date.birthdate({ min: 19, max: 88, mode: 'age' }),
    ).toISODate()!;
    await createPatient({
      first,
      last,
      email: `${first}.${last}.${i}@example.com`.toLowerCase().replace(/[^a-z0-9.@]/g, ''),
      dob,
      phone: `555-${faker.string.numeric(3)}-${faker.string.numeric(4)}`,
      child,
      createdAt: minutes(now, -faker.number.int({ min: 70, max: 700 }) * 24 * 60),
    });
  }

  // ---------- appointments (placed with the real availability engine) ----------
  interface SeedAppt {
    id: string;
    patient: SeedPatient;
    providerId: string;
    serviceKey: string;
    startsAt: Date;
    endsAt: Date;
    mode: VisitMode;
    status: AppointmentStatus;
    createdAt: Date;
    createdBy: string;
    reasonText: string;
  }
  const appointments: SeedAppt[] = [];
  const providerBusy = new Map<string, Busy[]>([...providers.values()].map((p) => [p.id, []]));
  const today = DateTime.now().setZone(TZ).startOf('day');
  const pastDays = daysBetween(
    today.minus({ days: PAST_DAYS }).toISODate()!,
    today.minus({ days: 1 }).toISODate()!,
    TZ,
    400,
  );
  const futureDays = daysBetween(
    today.plus({ days: 1 }).toISODate()!,
    today.plus({ days: FUTURE_DAYS }).toISODate()!,
    TZ,
    400,
  );
  const todayISO = today.toISODate()!;

  function servicesFor(p: SeedPatient) {
    return [...services.values()].filter((s) =>
      p.child ? s.key === 'wellchild' || s.key === 'sick' : s.key !== 'wellchild',
    );
  }
  function weighted<T extends { weight: number }>(xs: T[]): T {
    let r = faker.number.float({ min: 0, max: xs.reduce((a, x) => a + x.weight, 0) });
    for (const x of xs) if ((r -= x.weight) <= 0) return x;
    return xs[xs.length - 1];
  }

  /** Puts one appointment for `patient` on `day`, or returns null when the day is full. */
  function place(
    patient: SeedPatient,
    day: string,
    opts: { serviceKey?: string; providerKey?: ProviderKey; hour?: number; mode?: VisitMode } = {},
  ): SeedAppt | null {
    const service = opts.serviceKey
      ? services.get(opts.serviceKey)!
      : weighted(servicesFor(patient));
    let candidates = service.providers.map((k) => providers.get(k)!);
    if (patient.child)
      candidates = candidates.filter(
        (p) => p.id === providers.get('alvarez')!.id || service.key === 'sick',
      );
    if (opts.providerKey) candidates = [providers.get(opts.providerKey)!];
    // Patients mostly stick with the provider they saw before.
    const usual = candidates.find((c) => patient.providers.has(c.id));
    const provider = usual && chance(0.8) ? usual : pick(candidates);
    if (!provider) return null;
    const slots = slotsForDay(
      day,
      hoursByProvider.get(provider.id)!,
      providerBusy.get(provider.id)!,
      {
        durationMin: service.durationMin,
        bufferMin: service.bufferMin,
        timezone: TZ,
        earliest: new Date(0),
        latest: new Date('2100-01-01'),
      },
    ).filter(
      (s) => !patient.busy.some((b) => b.start < minutes(s, service.durationMin) && s < b.end),
    );
    const wanted =
      opts.hour !== undefined
        ? slots.filter((s) => DateTime.fromJSDate(s, { zone: TZ }).hour === opts.hour)
        : slots;
    if (wanted.length === 0) return null;
    const startsAt = pick(wanted);
    const endsAt = minutes(startsAt, service.durationMin);
    providerBusy
      .get(provider.id)!
      .push({ start: startsAt, end: minutes(endsAt, service.bufferMin) });
    patient.busy.push({ start: startsAt, end: endsAt });
    patient.providers.add(provider.id);
    const mode: VisitMode =
      opts.mode ??
      (service.mode === 'TELEHEALTH'
        ? 'TELEHEALTH'
        : service.mode === 'BOTH' && chance(0.35)
          ? 'TELEHEALTH'
          : 'IN_PERSON');
    const soap = SOAP[service.key];
    const isPast = endsAt < now;
    let status: AppointmentStatus = 'BOOKED';
    if (isPast) status = chance(0.08) ? 'CANCELLED' : chance(0.08) ? 'NO_SHOW' : 'COMPLETED';
    else if (startsAt <= now) status = 'CHECKED_IN';
    else if (chance(0.05)) status = 'CANCELLED';
    const lead =
      faker.number.int({ min: 2, max: 21 }) * 24 * 60 + faker.number.int({ min: 0, max: 600 });
    const createdAt = new Date(
      Math.min(minutes(startsAt, -lead).getTime(), now.getTime() - 3 * MIN),
    );
    const bookedByStaff = chance(0.4);
    const a: SeedAppt = {
      id: randomUUID(),
      patient,
      providerId: provider.id,
      serviceKey: service.key,
      startsAt,
      endsAt,
      mode,
      status,
      createdAt,
      createdBy: bookedByStaff ? pick(desks).id : patient.userId,
      reasonText: pick(soap).reason,
    };
    appointments.push(a);
    return a;
  }

  // The demo patient's story: three visits with Dr. Patel, a video check-in, and an upcoming video visit.
  const demoPast = [
    place(demo, pastDays[5], {
      serviceKey: 'physical',
      providerKey: 'patel',
      hour: 9,
      mode: 'IN_PERSON',
    }),
    place(demo, pastDays[30], {
      serviceKey: 'followup',
      providerKey: 'patel',
      hour: 10,
      mode: 'IN_PERSON',
    }),
    place(demo, pastDays[pastDays.length - 6], {
      serviceKey: 'checkin',
      providerKey: 'patel',
      hour: 14,
      mode: 'TELEHEALTH',
    }),
  ].filter((a): a is SeedAppt => a !== null);
  for (const a of demoPast) a.status = 'COMPLETED';
  const demoNextDay = futureDays.find(
    (d) =>
      [1, 2, 3, 4, 5].includes(DateTime.fromISO(d, { zone: TZ }).weekday) &&
      d > today.plus({ days: 1 }).toISODate()!,
  )!;
  const demoUpcoming = place(demo, demoNextDay, {
    serviceKey: 'followup',
    providerKey: 'patel',
    hour: 10,
    mode: 'TELEHEALTH',
  })!;
  demoUpcoming.status = 'BOOKED';

  // Today's clinic: a few visits done, one in progress, more to come (counted in the quotas below).
  for (let i = 0; i < 10; i++) place(pick(patients.slice(1)), todayISO);

  let guard = 0;
  while (appointments.filter((a) => a.endsAt < now).length < PAST_APPOINTMENTS && guard++ < 20_000)
    place(pick(patients.slice(1)), pick(pastDays));
  guard = 0;
  while (
    appointments.filter((a) => a.endsAt >= now).length < FUTURE_APPOINTMENTS &&
    guard++ < 20_000
  ) {
    // Busier in the next two weeks.
    const day = chance(0.6) ? pick(futureDays.slice(0, 14)) : pick(futureDays);
    place(pick(patients.slice(1)), day);
  }

  for (const a of appointments) {
    const svc = [...services.values()].find((s) => s.key === a.serviceKey)!;
    await prisma.appointment.create({
      data: {
        id: a.id,
        patientId: a.patient.id,
        providerId: a.providerId,
        serviceId: svc.id,
        startsAt: a.startsAt,
        endsAt: a.endsAt,
        blockedUntil: minutes(a.endsAt, svc.bufferMin),
        mode: a.mode,
        status: a.status,
        reasonEnc: crypto.encrypt('Appointment', 'reason', a.id, a.reasonText),
        checkedInAt:
          ['COMPLETED', 'CHECKED_IN'].includes(a.status) && a.mode === 'IN_PERSON'
            ? minutes(a.startsAt, -faker.number.int({ min: 2, max: 15 }))
            : null,
        cancelledAt:
          a.status === 'CANCELLED'
            ? minutes(a.startsAt, -faker.number.int({ min: 26 * 60, max: 6 * 24 * 60 }))
            : null,
        createdById: a.createdBy,
        createdAt: a.createdAt,
      },
    });
    const byStaff = a.createdBy !== a.patient.userId;
    const desk = desks.find((d) => d.id === a.createdBy);
    ev({
      actorId: a.createdBy,
      actorRole: byStaff ? 'FRONT_DESK' : 'PATIENT',
      actorName: byStaff ? desk!.name : a.patient.name,
      patientId: a.patient.id,
      resource: 'Appointment',
      resourceId: a.id,
      action: 'CREATE',
      fields: ['schedule', 'reason'],
      at: a.createdAt,
    });
    if (a.status === 'CANCELLED')
      ev({
        actorId: a.patient.userId,
        actorRole: 'PATIENT',
        actorName: a.patient.name,
        patientId: a.patient.id,
        resource: 'Appointment',
        resourceId: a.id,
        action: 'UPDATE',
        fields: ['status'],
        at: minutes(a.startsAt, -30 * 60),
      });
    if (['COMPLETED', 'CHECKED_IN'].includes(a.status) && a.mode === 'IN_PERSON') {
      const d = pick(desks);
      ev({
        actorId: d.id,
        actorRole: 'FRONT_DESK',
        actorName: d.name,
        patientId: a.patient.id,
        resource: 'Appointment',
        resourceId: a.id,
        action: 'UPDATE',
        fields: ['status'],
        at: minutes(a.startsAt, -5),
      });
    }
    if (a.status === 'NO_SHOW') {
      const d = pick(desks);
      ev({
        actorId: d.id,
        actorRole: 'FRONT_DESK',
        actorName: d.name,
        patientId: a.patient.id,
        resource: 'Appointment',
        resourceId: a.id,
        action: 'UPDATE',
        fields: ['status'],
        at: minutes(a.startsAt, 20),
      });
      await prisma.reminderLog.create({
        data: { key: `appt:${a.id}:noshow`, sentAt: minutes(a.startsAt, 61) },
      });
    }
  }

  // ---------- intake submissions ----------
  let submissions = 0;
  for (const a of appointments) {
    const doneRate =
      a.status === 'COMPLETED'
        ? 0.9
        : a.status === 'NO_SHOW'
          ? 0.5
          : a.status === 'BOOKED' && a.startsAt < minutes(now, 7 * 24 * 60)
            ? 0.55
            : a.status === 'CHECKED_IN'
              ? 0.9
              : 0;
    if (a === demoUpcoming || !chance(doneRate)) continue;
    for (const t of templates.values()) {
      if (t.appliesTo === 'TELEHEALTH' && a.mode !== 'TELEHEALTH') continue;
      const id = randomUUID();
      const completedAt = new Date(
        Math.min(
          minutes(a.startsAt, -faker.number.int({ min: 60, max: 4 * 24 * 60 })).getTime(),
          now.getTime() - MIN,
        ),
      );
      const answers =
        t.key === 'medical-history'
          ? {
              reason: a.reasonText,
              medications: pick([
                'none',
                'metformin 1000 mg twice daily',
                'lisinopril 10 mg daily',
                'atorvastatin 20 mg',
                'sertraline 50 mg',
              ]),
              allergies: pick(['None known', 'Penicillin', 'Sulfa drugs', 'Peanuts', 'Latex']),
              smoking: pick(['Never', 'Never', 'Former', 'Current']),
              pregnant: false,
            }
          : t.key === 'consent-to-treat'
            ? { consent: true, privacy: true }
            : { location: 'New York', private: true };
      let signatureFileId: string | null = null;
      if (t.key !== 'medical-history') {
        signatureFileId = randomUUID();
        const fileKey = `patients/${a.patient.id}/${signatureFileId}`;
        await storage.put(fileKey, SIGNATURE_PNG, 'image/png');
        await prisma.document.create({
          data: {
            id: signatureFileId,
            patientId: a.patient.id,
            uploadedById: a.patient.userId,
            category: 'CONSENT',
            fileNameEnc: crypto.encrypt(
              'Document',
              'fileName',
              signatureFileId,
              `signature-${t.key}.png`,
            ),
            fileKey,
            mime: 'image/png',
            size: SIGNATURE_PNG.length,
            sha256: 'seed',
            scanStatus: 'CLEAN',
            scanDetail: 'mock scanner: no signature matched',
            createdAt: completedAt,
          },
        });
      }
      await prisma.intakeSubmission.create({
        data: {
          id,
          appointmentId: a.id,
          patientId: a.patient.id,
          templateId: t.id,
          templateKey: t.key,
          templateVersion: t.version,
          answersEnc: crypto.encryptJson('IntakeSubmission', 'answers', id, answers),
          signatureFileId,
          completedAt,
        },
      });
      ev({
        actorId: a.patient.userId,
        actorRole: 'PATIENT',
        actorName: a.patient.name,
        patientId: a.patient.id,
        resource: 'IntakeSubmission',
        resourceId: id,
        action: 'CREATE',
        fields: Object.keys(answers),
        at: completedAt,
      });
      submissions++;
    }
  }

  // ---------- encounters, summaries, recalls ----------
  let encounters = 0;
  let summaries = 0;
  let recalls = 0;
  for (const a of appointments.filter(
    (x) => x.status === 'COMPLETED' || (x.status === 'CHECKED_IN' && chance(0.5)),
  )) {
    const provider = providerByUser.get(a.providerId)!;
    const tpl =
      SOAP[a.serviceKey].find((s) => s.reason === a.reasonText) ?? pick(SOAP[a.serviceKey]);
    const id = randomUUID();
    const signed = a.status === 'COMPLETED';
    const signedAt = signed
      ? new Date(
          Math.min(
            minutes(a.endsAt, faker.number.int({ min: 5, max: 90 })).getTime(),
            now.getTime() - MIN,
          ),
        )
      : null;
    const soap = {
      subjective: tpl.subjective,
      objective: tpl.objective,
      assessment: tpl.assessment,
      plan: tpl.plan,
    };
    await prisma.encounter.create({
      data: {
        id,
        appointmentId: a.id,
        providerId: a.providerId,
        patientId: a.patient.id,
        status: signed ? 'SIGNED' : 'DRAFT',
        soapEnc: crypto.encryptJson(
          'Encounter',
          'soap',
          id,
          signed ? soap : { ...soap, assessment: '', plan: '' },
        ),
        signedAt,
        createdAt: a.startsAt,
        updatedAt: signedAt ?? a.startsAt,
      },
    });
    encounters++;
    const actor = {
      actorId: provider.userId,
      actorRole: 'PROVIDER' as Role,
      actorName: provider.name,
      patientId: a.patient.id,
    };
    ev({
      ...actor,
      resource: 'Patient',
      resourceId: a.patient.id,
      action: 'READ',
      fields: ['name', 'dob', 'phone', 'address', 'insurance', 'emergencyContact'],
      at: minutes(a.startsAt, -2),
    });
    ev({
      ...actor,
      resource: 'IntakeSubmission',
      action: 'READ',
      fields: ['answers'],
      at: minutes(a.startsAt, -1),
    });
    ev({
      ...actor,
      resource: 'Encounter',
      resourceId: id,
      action: 'CREATE',
      fields: ['subjective', 'objective', 'assessment', 'plan'],
      at: a.startsAt,
    });
    if (!signed || !signedAt) continue;
    ev({
      ...actor,
      resource: 'Encounter',
      resourceId: id,
      action: 'UPDATE',
      fields: ['status'],
      at: signedAt,
    });

    // A few notes were amended after signing (new version, original untouched).
    if (chance(0.04) || (a.patient === demo && a === demoPast[1])) {
      const amendId = randomUUID();
      const amendedAt = minutes(signedAt, 24 * 60);
      if (amendedAt < now) {
        await prisma.encounter.create({
          data: {
            id: amendId,
            appointmentId: a.id,
            providerId: a.providerId,
            patientId: a.patient.id,
            status: 'SIGNED',
            version: 2,
            amendsId: id,
            amendReason: 'Lab result received after the visit',
            soapEnc: crypto.encryptJson('Encounter', 'soap', amendId, {
              ...soap,
              plan: `${soap.plan} Addendum: lab result reviewed with patient by phone.`,
            }),
            signedAt: amendedAt,
            createdAt: amendedAt,
            updatedAt: amendedAt,
          },
        });
        ev({
          ...actor,
          resource: 'Encounter',
          resourceId: amendId,
          action: 'CREATE',
          fields: ['subjective', 'objective', 'assessment', 'plan'],
          at: amendedAt,
          reason: null,
        });
        encounters++;
      }
    }
    if (chance(0.78) || a.patient === demo) {
      const sid = randomUUID();
      const sharedAt = minutes(signedAt, 3);
      const readAt = chance(0.65)
        ? minutes(sharedAt, faker.number.int({ min: 30, max: 3 * 24 * 60 }))
        : null;
      await prisma.visitSummary.create({
        data: {
          id: sid,
          encounterId: id,
          patientId: a.patient.id,
          contentEnc: crypto.encrypt('VisitSummary', 'content', sid, tpl.summary),
          createdById: provider.userId,
          sharedAt,
          readAt: readAt && readAt < now ? readAt : null,
          createdAt: sharedAt,
        },
      });
      ev({
        ...actor,
        resource: 'VisitSummary',
        resourceId: sid,
        action: 'CREATE',
        fields: ['content'],
        at: sharedAt,
      });
      if (readAt && readAt < now)
        ev({
          actorId: a.patient.userId,
          actorRole: 'PATIENT',
          actorName: a.patient.name,
          patientId: a.patient.id,
          resource: 'VisitSummary',
          resourceId: sid,
          action: 'READ',
          fields: ['content'],
          at: readAt,
        });
      summaries++;
    }
    if (tpl.recall && chance(0.7)) {
      const rid = randomUUID();
      const due = DateTime.fromJSDate(a.startsAt, { zone: TZ })
        .plus({ months: tpl.recall.months })
        .toISODate()!;
      const done = due < todayISO && chance(0.5);
      await prisma.recallTask.create({
        data: {
          id: rid,
          patientId: a.patient.id,
          providerId: a.providerId,
          encounterId: id,
          dueDate: new Date(`${due}T00:00:00Z`),
          noteEnc: crypto.encrypt('RecallTask', 'note', rid, tpl.recall.note),
          done,
          doneAt: done ? minutes(now, -faker.number.int({ min: 60, max: 9000 })) : null,
          createdAt: signedAt,
        },
      });
      ev({
        ...actor,
        resource: 'RecallTask',
        resourceId: rid,
        action: 'CREATE',
        fields: ['note', 'dueDate'],
        at: signedAt,
      });
      recalls++;
    }
  }

  // ---------- documents (generated PDFs, stored with SSE) ----------
  let documents = 0;
  async function addDocument(
    p: SeedPatient,
    category: DocumentCategory,
    fileName: string,
    body: Buffer,
    by: { id: string; role: Role; name: string },
    at: Date,
    shared: boolean,
  ) {
    const id = randomUUID();
    const fileKey = `patients/${p.id}/${id}`;
    await storage.put(fileKey, body, 'application/pdf');
    await prisma.document.create({
      data: {
        id,
        patientId: p.id,
        uploadedById: by.id,
        category,
        fileNameEnc: crypto.encrypt('Document', 'fileName', id, fileName),
        fileKey,
        mime: 'application/pdf',
        size: body.length,
        sha256: 'seed',
        scanStatus: 'CLEAN',
        scanDetail: 'mock scanner: no signature matched',
        sharedWithPatient: shared,
        createdAt: at,
      },
    });
    ev({
      actorId: by.id,
      actorRole: by.role,
      actorName: by.name,
      patientId: p.id,
      resource: 'Document',
      resourceId: id,
      action: 'CREATE',
      fields: ['file'],
      at,
    });
    documents++;
    return id;
  }
  for (const p of patients) {
    const visits = appointments.filter((a) => a.patient === p && a.status === 'COMPLETED');
    const insuranceAt = minutes(now, -faker.number.int({ min: 20, max: 200 }) * 24 * 60);
    if (p === demo || chance(0.7)) {
      await addDocument(
        p,
        'INSURANCE',
        'insurance-card.pdf',
        await cardPdf(pick(['Acme Health', 'Blue River PPO', 'Hudson Valley HMO']), [
          `Member: ${p.name}`,
          `ID: ${faker.string.alphanumeric({ length: 10, casing: 'upper' })}`,
          `Group: ${faker.string.numeric(6)}`,
        ]),
        { id: p.userId, role: 'PATIENT', name: p.name },
        insuranceAt,
        false,
      );
    }
    for (const v of visits.slice(0, p === demo ? 2 : 1)) {
      if (p !== demo && !chance(0.55)) continue;
      const provider = providerByUser.get(v.providerId)!;
      const panel = pick(LAB_PANELS);
      const at = minutes(v.endsAt, 2 * 24 * 60);
      if (at > now) continue;
      await addDocument(
        p,
        'LAB',
        `${panel.name.toLowerCase().replace(/\s+/g, '-')}.pdf`,
        await labPdf(p.name, p.dob, panel, at),
        { id: provider.userId, role: 'PROVIDER', name: provider.name },
        at,
        p === demo || chance(0.7),
      );
    }
  }

  // ---------- messaging ----------
  let threads = 0;
  const threadPatients = [demo, ...faker.helpers.arrayElements(patients.slice(1), 70)];
  for (const p of threadPatients) {
    const tpl = p === demo ? MESSAGE_THREADS[0] : pick(MESSAGE_THREADS);
    const providerId = [...p.providers][0];
    const provider = providerId ? providerByUser.get(providerId) : undefined;
    const tid = randomUUID();
    const startedAt = minutes(now, -faker.number.int({ min: 30, max: 40 * 24 * 60 }));
    await prisma.thread.create({
      data: {
        id: tid,
        patientId: p.id,
        subjectEnc: crypto.encrypt('Thread', 'subject', tid, tpl.subject),
        createdById: p.userId,
        lastMessageAt: startedAt,
        createdAt: startedAt,
      },
    });
    const m1 = randomUUID();
    const answered = p === demo || chance(0.85);
    const replyAt = minutes(startedAt, faker.number.int({ min: 12, max: 9 * 60 }));
    const replier =
      provider && chance(0.4)
        ? { id: provider.userId, role: 'PROVIDER' as Role, name: provider.name }
        : (() => {
            const d = pick(desks);
            return { id: d.id, role: 'FRONT_DESK' as Role, name: d.name };
          })();
    await prisma.messageItem.create({
      data: {
        id: m1,
        threadId: tid,
        senderId: p.userId,
        senderRole: 'PATIENT',
        senderName: p.name,
        bodyEnc: crypto.encrypt('MessageItem', 'body', m1, tpl.patient),
        readAt: answered && replyAt < now ? minutes(replyAt, -2) : null,
        createdAt: startedAt,
      },
    });
    ev({
      actorId: p.userId,
      actorRole: 'PATIENT',
      actorName: p.name,
      patientId: p.id,
      resource: 'Thread',
      resourceId: tid,
      action: 'CREATE',
      fields: ['subject', 'body'],
      at: startedAt,
    });
    let last = startedAt;
    if (answered && replyAt < now) {
      const m2 = randomUUID();
      const body = tpl.staff.replace(
        '{provider}',
        provider?.name.replace(/^Dr\. /, '').split(',')[0] ?? 'Patel',
      );
      const read = chance(0.75) ? minutes(replyAt, faker.number.int({ min: 10, max: 600 })) : null;
      await prisma.messageItem.create({
        data: {
          id: m2,
          threadId: tid,
          senderId: replier.id,
          senderRole: replier.role,
          senderName: replier.name,
          bodyEnc: crypto.encrypt('MessageItem', 'body', m2, body),
          readAt: read && read < now ? read : null,
          createdAt: replyAt,
        },
      });
      ev({
        actorId: replier.id,
        actorRole: replier.role,
        actorName: replier.name,
        patientId: p.id,
        resource: 'Thread',
        resourceId: tid,
        action: 'READ',
        fields: ['subject', 'body'],
        at: minutes(replyAt, -2),
      });
      ev({
        actorId: replier.id,
        actorRole: replier.role,
        actorName: replier.name,
        patientId: p.id,
        resource: 'MessageItem',
        resourceId: m2,
        action: 'CREATE',
        fields: ['body'],
        at: replyAt,
      });
      last = replyAt;
    }
    await prisma.thread.update({ where: { id: tid }, data: { lastMessageAt: last } });
    threads++;
  }

  // ---------- care team, waitlist, deletion request ----------
  for (const p of patients) {
    const usual = [...p.providers][0];
    if (!usual || !chance(0.7)) continue;
    await prisma.careAssignment.create({
      data: {
        providerId: usual,
        patientId: p.id,
        reason: p.child ? 'Pediatrician' : 'Primary care provider',
        createdById: admin.id,
      },
    });
  }
  for (const p of faker.helpers.arrayElements(patients.slice(1), 6)) {
    const svc = pick(servicesFor(p));
    const wid = randomUUID();
    await prisma.waitlistEntry.create({
      data: {
        id: wid,
        patientId: p.id,
        serviceId: svc.id,
        noteEnc: crypto.encrypt(
          'WaitlistEntry',
          'note',
          wid,
          pick([
            'Prefers mornings',
            'Any day after 3 pm',
            'Wants the first cancellation',
            'Mondays or Fridays only',
          ]),
        ),
        createdById: desks[0].id,
        createdAt: minutes(now, -faker.number.int({ min: 60, max: 7 * 24 * 60 })),
      },
    });
  }
  const leaving = patients[patients.length - 1];
  const delId = randomUUID();
  const delAt = minutes(now, -26 * 60);
  await prisma.deletionRequest.create({
    data: {
      id: delId,
      patientId: leaving.id,
      reasonEnc: crypto.encrypt(
        'DeletionRequest',
        'reason',
        delId,
        'Moving out of state and switching clinics.',
      ),
      createdAt: delAt,
    },
  });
  ev({
    actorId: leaving.userId,
    actorRole: 'PATIENT',
    actorName: leaving.name,
    patientId: leaving.id,
    resource: 'DeletionRequest',
    resourceId: delId,
    action: 'CREATE',
    fields: ['reason'],
    at: delAt,
  });

  // ---------- security story for the audit viewer ----------
  const okafor = providers.get('okafor')!;
  const brooks = providers.get('brooks')!;
  const patelOnly = patients.find(
    (p) =>
      p !== demo &&
      !p.child &&
      p.providers.size === 1 &&
      p.providers.has(providers.get('patel')!.id),
  )!;
  const bgAt = minutes(now, -5 * 24 * 60 + 13);
  ev({
    actorId: okafor.userId,
    actorRole: 'PROVIDER',
    actorName: okafor.name,
    patientId: patelOnly.id,
    resource: 'Patient',
    resourceId: patelOnly.id,
    action: 'READ',
    outcome: 'DENIED',
    reason: 'denied: demographics.read',
    at: minutes(bgAt, -1),
  });
  await prisma.breakGlassGrant.create({
    data: {
      id: randomUUID(),
      userId: okafor.userId,
      patientId: patelOnly.id,
      reason: BREAK_GLASS_REASON,
      expiresAt: minutes(bgAt, 60),
      createdAt: bgAt,
    },
  });
  ev({
    actorId: okafor.userId,
    actorRole: 'PROVIDER',
    actorName: okafor.name,
    patientId: patelOnly.id,
    resource: 'Patient',
    resourceId: patelOnly.id,
    action: 'BREAK_GLASS',
    reason: BREAK_GLASS_REASON,
    at: bgAt,
  });
  for (const [i, resource] of (
    ['Patient', 'IntakeSubmission', 'Encounter', 'Document'] as const
  ).entries()) {
    ev({
      actorId: okafor.userId,
      actorRole: 'PROVIDER',
      actorName: okafor.name,
      patientId: patelOnly.id,
      resource,
      action: 'READ' as AuditAction,
      fields: [],
      reason: BREAK_GLASS_REASON,
      at: minutes(bgAt, i + 1),
    });
  }
  const probe = pick(patients.filter((p) => p !== demo && !p.providers.has(brooks.id)));
  ev({
    actorId: brooks.userId,
    actorRole: 'PROVIDER',
    actorName: brooks.name,
    patientId: probe.id,
    resource: 'Patient',
    resourceId: probe.id,
    action: 'READ',
    outcome: 'DENIED',
    reason: DENIED_PROBE_REASON,
    at: minutes(now, -3 * 24 * 60),
  });

  // Staff sign-ins on working days, and the front desk's morning schedule review.
  for (const day of [...pastDays, todayISO]) {
    const d = DateTime.fromISO(day, { zone: TZ });
    if (d.weekday > 6) continue;
    for (const s of [
      admin,
      ...desks,
      ...[...providers.values()].map((p) => ({
        id: p.userId,
        name: p.name,
        role: 'PROVIDER' as Role,
      })),
    ]) {
      const at = d.set({ hour: 7, minute: faker.number.int({ min: 30, max: 59 }) }).toJSDate();
      if (at < now && chance(0.85))
        ev({
          actorId: s.id,
          actorRole: s.role,
          actorName: s.name,
          resource: 'Session',
          action: 'LOGIN',
          at,
          ip: '10.0.1.20',
          userAgent: 'Mozilla/5.0 (clinic workstation)',
        });
    }
  }

  // ---------- write the audit chain in time order ----------
  events.sort((a, b) => a.at!.getTime() - b.at!.getTime());
  for (let i = 0; i < events.length; i += 1000) {
    await audit.append(
      events
        .slice(i, i + 1000)
        .map((e) => ({ ip: '10.0.1.20', userAgent: 'Mozilla/5.0 (seed)', ...e })),
    );
  }
  const chain = await audit.verifyChain();

  const counts = {
    patients: patients.length,
    appointments: appointments.length,
    past: appointments.filter((a) => a.endsAt < now).length,
    upcoming: appointments.filter((a) => a.endsAt >= now).length,
    submissions,
    encounters,
    summaries,
    recalls,
    documents,
    threads,
    auditEvents: events.length,
    chainOk: chain.ok,
    seconds: Math.round((Date.now() - started) / 100) / 10,
  };
  console.log(JSON.stringify(counts));
  console.log(
    `Logins (password ${PASSWORD}): patient@clinicdesk.dev, doctor@clinicdesk.dev, frontdesk@clinicdesk.dev, admin@clinicdesk.dev. Staff TOTP secret (dev only): ${DEMO_TOTP_SECRET}`,
  );
  await prisma.$disconnect();
  if (!chain.ok) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
