import { z } from 'zod';
import { formSchema } from './form-schema';
import { DOCUMENT_CATEGORIES } from './permissions';

/** Request schemas shared with the web app (src/lib/shared/schemas.ts). */

const COMMON_PASSWORDS = new Set([
  'password1!',
  'password123!',
  'passw0rd!',
  'welcome1!',
  'qwerty123!',
  'letmein1!',
  'admin123!',
  'changeme1!',
  'iloveyou1!',
  'p@ssw0rd',
  'p@ssword1',
]);

export const passwordSchema = z
  .string()
  .min(8, 'At least 8 characters')
  .max(128, 'At most 128 characters')
  .refine((p) => /[A-Za-z]/.test(p), 'Include a letter')
  .refine((p) => /\d/.test(p), 'Include a digit')
  .refine((p) => /[^A-Za-z0-9]/.test(p), 'Include a symbol')
  .refine((p) => !COMMON_PASSWORDS.has(p.toLowerCase()), 'This password is too common');

export const emailSchema = z.string().trim().toLowerCase().email('Enter a valid email').max(254);
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const phoneSchema = z
  .string()
  .trim()
  .refine((p) => {
    const digits = p.replace(/\D/g, '');
    return digits.length === 10 || (digits.length === 11 && digits.startsWith('1'));
  }, 'Enter a 10-digit US phone number');
const name = z.string().trim().min(1, 'Required').max(80);
const uuid = z.string().uuid();
const totpCode = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');

// ---------- auth ----------
export const signupSchema = z.object({
  firstName: name,
  lastName: name,
  email: emailSchema,
  password: passwordSchema,
  dob: isoDate,
  phone: phoneSchema.optional(),
});
export const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) });
export const mfaVerifySchema = z.object({ mfaToken: z.string().min(1), code: totpCode });
export const mfaSetupSchema = z.object({ mfaToken: z.string().min(1).optional() });
export const mfaEnableSchema = z.object({ mfaToken: z.string().min(1).optional(), code: totpCode });
export const mfaDisableSchema = z.object({ password: z.string().min(1), code: totpCode });
export const forgotPasswordSchema = z.object({ email: emailSchema });
export const resetPasswordSchema = z.object({
  token: z.string().min(10),
  password: passwordSchema,
});
export const verifyEmailSchema = z.object({ token: z.string().min(10) });
export const acceptInviteSchema = z.object({ token: z.string().min(10), password: passwordSchema });

// ---------- patient profile ----------
export const addressSchema = z.object({
  line1: z.string().trim().min(1).max(120),
  line2: z.string().trim().max(120).optional(),
  city: z.string().trim().min(1).max(80),
  state: z.string().trim().length(2),
  zip: z
    .string()
    .trim()
    .regex(/^\d{5}(-\d{4})?$/, 'Enter a ZIP code'),
});
export const insuranceSchema = z.object({
  carrier: z.string().trim().min(1).max(80),
  memberId: z.string().trim().min(1).max(40),
  groupNumber: z.string().trim().max(40).optional(),
});
export const emergencyContactSchema = z.object({
  name: name,
  relationship: z.string().trim().min(1).max(40),
  phone: phoneSchema,
});
export const profileUpdateSchema = z.object({
  firstName: name.optional(),
  lastName: name.optional(),
  dob: isoDate.optional(),
  phone: phoneSchema.nullable().optional(),
  address: addressSchema.nullable().optional(),
  insurance: insuranceSchema.nullable().optional(),
  emergencyContact: emergencyContactSchema.nullable().optional(),
});
/** Front desk registering a walk-in or phone patient without a portal account. */
export const createPatientSchema = z.object({
  firstName: name,
  lastName: name,
  dob: isoDate,
  phone: phoneSchema.optional(),
});

// ---------- scheduling ----------
export const VISIT_MODES = ['IN_PERSON', 'TELEHEALTH'] as const;
export const availabilityQuerySchema = z.object({
  serviceId: uuid,
  providerId: uuid.optional(),
  from: isoDate,
  to: isoDate,
});
export const bookAppointmentSchema = z.object({
  serviceId: uuid,
  /** A provider id, or "any" for the first available provider. */
  providerId: z.union([uuid, z.literal('any')]),
  startsAt: z.string().datetime({ offset: true }),
  mode: z.enum(VISIT_MODES),
  reason: z.string().trim().max(500).optional(),
  /** Staff only: who the appointment is for. Patients always book for themselves. */
  patientId: uuid.optional(),
});
export const updateAppointmentSchema = z
  .object({
    action: z.enum(['cancel', 'reschedule']),
    startsAt: z.string().datetime({ offset: true }).optional(),
    providerId: z.union([uuid, z.literal('any')]).optional(),
  })
  .refine((u) => u.action === 'cancel' || u.startsAt !== undefined, {
    message: 'A new start time is required',
    path: ['startsAt'],
  });
export const walkInSchema = z.object({
  patientId: uuid,
  serviceId: uuid,
  providerId: uuid,
  reason: z.string().trim().max(500).optional(),
});
export const calendarQuerySchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
  providerId: uuid.optional(),
});
export const waitlistCreateSchema = z.object({
  patientId: uuid,
  serviceId: uuid,
  providerId: uuid.optional(),
  note: z.string().trim().max(500).optional(),
});

// ---------- intake ----------
export const INTAKE_APPLIES_TO = ['ALL', 'IN_PERSON', 'TELEHEALTH'] as const;
export const intakeSubmissionSchema = z.object({
  appointmentId: uuid,
  templateId: uuid,
  answers: z.record(z.union([z.string().max(4000), z.boolean()])),
  /** Drawn signature as a PNG data URL. */
  signaturePng: z
    .string()
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, 'Signature must be a PNG data URL')
    .max(700_000)
    .optional(),
});
export const templateUpsertSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(''),
  appliesTo: z.enum(INTAKE_APPLIES_TO).default('ALL'),
  active: z.boolean().default(true),
  schema: formSchema,
});

// ---------- documents ----------
export const documentUploadSchema = z.object({
  category: z.enum(DOCUMENT_CATEGORIES),
  /** Staff only: share the document with the patient in the portal. */
  sharedWithPatient: z
    .union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])
    .optional(),
});
export const documentShareSchema = z.object({ sharedWithPatient: z.boolean() });

// ---------- messaging ----------
export const threadCreateSchema = z.object({
  subject: z.string().trim().min(1).max(150),
  body: z.string().trim().min(1).max(5000),
  /** Staff only. */
  patientId: uuid.optional(),
  attachmentDocId: uuid.optional(),
});
export const messageCreateSchema = z.object({
  body: z.string().trim().min(1).max(5000),
  attachmentDocId: uuid.optional(),
});

// ---------- clinical ----------
export const soapSchema = z.object({
  subjective: z.string().max(20_000).default(''),
  objective: z.string().max(20_000).default(''),
  assessment: z.string().max(20_000).default(''),
  plan: z.string().max(20_000).default(''),
});
export type Soap = z.infer<typeof soapSchema>;
export const encounterCreateSchema = z.object({ appointmentId: uuid });
export const encounterUpdateSchema = z.object({ soap: soapSchema });
export const encounterAmendSchema = z.object({ reason: z.string().trim().min(5).max(500) });
export const visitSummaryCreateSchema = z.object({
  encounterId: uuid,
  content: z.string().trim().min(1).max(20_000),
  share: z.boolean().default(true),
});
export const recallCreateSchema = z
  .object({
    patientId: uuid,
    encounterId: uuid.optional(),
    dueInMonths: z.number().int().min(1).max(36).optional(),
    dueDate: isoDate.optional(),
    note: z.string().trim().min(1).max(500),
  })
  .refine((r) => r.dueInMonths !== undefined || r.dueDate !== undefined, {
    message: 'Give dueInMonths or dueDate',
    path: ['dueInMonths'],
  });
export const recallUpdateSchema = z.object({ done: z.boolean() });
export const breakGlassSchema = z.object({
  reason: z.string().trim().min(15, 'Describe the emergency in at least 15 characters').max(500),
});
export const careAssignmentSchema = z.object({
  providerId: uuid,
  reason: z.string().trim().min(3).max(200),
});

// ---------- admin ----------
export const STAFF_INVITE_ROLES = ['FRONT_DESK', 'PROVIDER', 'ADMIN'] as const;
export const staffInviteSchema = z.object({
  email: emailSchema,
  name: name,
  role: z.enum(STAFF_INVITE_ROLES),
  specialty: z.string().trim().max(80).optional(),
});
export const staffUpdateSchema = z.object({
  role: z.enum(STAFF_INVITE_ROLES).optional(),
  active: z.boolean().optional(),
  resetMfa: z.literal(true).optional(),
});
export const SERVICE_MODES = ['IN_PERSON', 'TELEHEALTH', 'BOTH'] as const;
export const serviceUpsertSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(''),
  durationMin: z
    .number()
    .int()
    .min(5)
    .max(240)
    .refine((n) => n % 5 === 0, 'Multiple of 5 minutes'),
  bufferMin: z.number().int().min(0).max(60),
  mode: z.enum(SERVICE_MODES),
  active: z.boolean().default(true),
  providerIds: z.array(uuid).min(1, 'Pick at least one provider'),
});
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm');
export const providerHoursSchema = z.object({
  days: z
    .array(
      z
        .object({
          weekday: z.number().int().min(1).max(7),
          start: hhmm,
          end: hhmm,
          breakStart: hhmm.nullable().optional(),
          breakEnd: hhmm.nullable().optional(),
        })
        .refine((d) => d.start < d.end, { message: 'End must be after start', path: ['end'] })
        .refine((d) => !d.breakStart === !d.breakEnd, {
          message: 'Give both break times',
          path: ['breakEnd'],
        })
        .refine(
          (d) =>
            !d.breakStart ||
            (d.breakStart >= d.start && d.breakEnd! <= d.end && d.breakStart < d.breakEnd!),
          {
            message: 'Break must sit inside working hours',
            path: ['breakStart'],
          },
        ),
    )
    .max(7)
    .refine(
      (days) => new Set(days.map((d) => d.weekday)).size === days.length,
      'One row per weekday',
    ),
});
export const policiesSchema = z.object({
  clinicName: z.string().trim().min(1).max(80),
  timezone: z.string().min(3).max(60),
  cancellationWindowHours: z.number().int().min(0).max(168),
  minBookingNoticeHours: z.number().int().min(0).max(168),
  maxBookingDays: z.number().int().min(1).max(365),
  reminderHoursBefore: z.array(z.number().int().min(1).max(336)).max(4),
  intakeReminderHoursBefore: z.number().int().min(1).max(336),
});
export type Policies = z.infer<typeof policiesSchema>;
export const DEFAULT_POLICIES: Policies = {
  clinicName: 'Riverside Family Health',
  timezone: 'America/New_York',
  cancellationWindowHours: 24,
  minBookingNoticeHours: 2,
  maxBookingDays: 60,
  reminderHoursBefore: [48, 2],
  intakeReminderHoursBefore: 24,
};
export const AUDIT_ACTIONS = [
  'READ',
  'CREATE',
  'UPDATE',
  'DELETE',
  'EXPORT',
  'LOGIN',
  'BREAK_GLASS',
] as const;
export const auditQuerySchema = z.object({
  patientId: uuid.optional(),
  actor: uuid.optional(),
  action: z.enum(AUDIT_ACTIONS).optional(),
  outcome: z.enum(['ALLOWED', 'DENIED']).optional(),
  resource: z.string().max(40).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const deletionRequestSchema = z.object({ reason: z.string().trim().max(1000).optional() });
export const deletionDecisionSchema = z.object({
  approve: z.boolean(),
  note: z.string().trim().max(500).optional(),
});
export const analyticsQuerySchema = z.object({
  days: z.coerce.number().int().min(7).max(180).default(30),
});
export const patientSearchSchema = z.object({
  q: z.string().trim().max(120).default(''),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
