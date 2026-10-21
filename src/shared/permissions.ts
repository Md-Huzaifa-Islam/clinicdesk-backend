/**
 * Spec §3 access matrix. Shared verbatim with the web app (src/lib/shared/permissions.ts).
 *
 * Scopes:
 * - `all`         any patient
 * - `own`         only the caller's own patient record
 * - `care`        patients the provider has a care relationship with (or a break-glass grant)
 * - `nonClinical` any patient, but only non-clinical document categories
 * - `none`        denied
 */
export const ROLES = ['PATIENT', 'FRONT_DESK', 'PROVIDER', 'ADMIN'] as const;
export type Role = (typeof ROLES)[number];
export const STAFF_ROLES: readonly Role[] = ['FRONT_DESK', 'PROVIDER', 'ADMIN'];

export type Scope = 'all' | 'own' | 'care' | 'nonClinical' | 'none';

export const CAPABILITIES = [
  'demographics.read',
  'demographics.write',
  'appointments.read',
  'appointments.write',
  'appointments.checkin',
  'intake.read',
  'intake.write',
  'clinical.read',
  'clinical.write',
  'summaries.read',
  'documents.read',
  'documents.write',
  'messages.read',
  'messages.write',
  'recalls.read',
  'recalls.write',
  'audit.read',
  'privacy.export',
  'patients.search',
  'patients.register',
  'careTeam.manage',
  'breakGlass',
  'admin.manage',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

type Matrix = Record<Capability, Record<Role, Scope>>;

export const ACCESS_MATRIX: Matrix = {
  'demographics.read': { PATIENT: 'own', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'all' },
  'demographics.write': { PATIENT: 'own', FRONT_DESK: 'all', PROVIDER: 'none', ADMIN: 'all' },
  'appointments.read': { PATIENT: 'own', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'all' },
  // Providers book only on their own schedule (checked in the scheduling service).
  'appointments.write': { PATIENT: 'own', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'all' },
  'appointments.checkin': { PATIENT: 'none', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'all' },
  // Intake answers are medical history: clinical. Front desk sees completion status only.
  'intake.read': { PATIENT: 'own', FRONT_DESK: 'none', PROVIDER: 'care', ADMIN: 'all' },
  'intake.write': { PATIENT: 'own', FRONT_DESK: 'none', PROVIDER: 'none', ADMIN: 'none' },
  'clinical.read': { PATIENT: 'none', FRONT_DESK: 'none', PROVIDER: 'care', ADMIN: 'all' },
  'clinical.write': { PATIENT: 'none', FRONT_DESK: 'none', PROVIDER: 'care', ADMIN: 'none' },
  // Patients see only summaries that were shared with them.
  'summaries.read': { PATIENT: 'own', FRONT_DESK: 'none', PROVIDER: 'care', ADMIN: 'all' },
  'documents.read': { PATIENT: 'own', FRONT_DESK: 'nonClinical', PROVIDER: 'care', ADMIN: 'all' },
  'documents.write': { PATIENT: 'own', FRONT_DESK: 'nonClinical', PROVIDER: 'care', ADMIN: 'all' },
  'messages.read': { PATIENT: 'own', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'none' },
  'messages.write': { PATIENT: 'own', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'none' },
  'recalls.read': { PATIENT: 'none', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'all' },
  'recalls.write': { PATIENT: 'none', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'none' },
  // Patients see their own access history; only admins see the whole log.
  'audit.read': { PATIENT: 'own', FRONT_DESK: 'none', PROVIDER: 'none', ADMIN: 'all' },
  'privacy.export': { PATIENT: 'own', FRONT_DESK: 'none', PROVIDER: 'none', ADMIN: 'none' },
  'patients.search': { PATIENT: 'none', FRONT_DESK: 'all', PROVIDER: 'care', ADMIN: 'all' },
  'patients.register': { PATIENT: 'none', FRONT_DESK: 'all', PROVIDER: 'none', ADMIN: 'all' },
  'careTeam.manage': { PATIENT: 'none', FRONT_DESK: 'all', PROVIDER: 'none', ADMIN: 'all' },
  breakGlass: { PATIENT: 'none', FRONT_DESK: 'none', PROVIDER: 'care', ADMIN: 'none' },
  'admin.manage': { PATIENT: 'none', FRONT_DESK: 'none', PROVIDER: 'none', ADMIN: 'all' },
};

export function scopeFor(role: Role, capability: Capability): Scope {
  return ACCESS_MATRIX[capability][role];
}

export function can(role: Role, capability: Capability): boolean {
  return scopeFor(role, capability) !== 'none';
}

export const CLINICAL_DOCUMENT_CATEGORIES = ['LAB', 'CLINICAL'] as const;
export const DOCUMENT_CATEGORIES = [
  'LAB',
  'ID',
  'INSURANCE',
  'CLINICAL',
  'CONSENT',
  'OTHER',
] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export function isClinicalCategory(category: DocumentCategory): boolean {
  return (CLINICAL_DOCUMENT_CATEGORIES as readonly string[]).includes(category);
}

export const IDLE_TIMEOUT_MINUTES: Record<Role, number> = {
  PATIENT: 30,
  FRONT_DESK: 15,
  PROVIDER: 15,
  ADMIN: 15,
};

export function mfaRequired(role: Role): boolean {
  return STAFF_ROLES.includes(role);
}
