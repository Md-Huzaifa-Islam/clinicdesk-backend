/**
 * The single registry of encrypted columns. It drives:
 * - the AAD of every ciphertext (`<model>.<field>.<rowId>`),
 * - the pino redaction list (src/app.module.ts),
 * - the "unreadable in raw SQL" test (test/encryption.e2e-spec.ts).
 */
export const ENCRYPTED_FIELDS = {
  User: { table: 'users', fields: { email: 'email_enc', mfaSecret: 'mfa_secret_enc' } },
  StaffInvite: { table: 'staff_invites', fields: { email: 'email_enc' } },
  Patient: {
    table: 'patients',
    fields: {
      dob: 'dob_enc',
      phone: 'phone_enc',
      address: 'address_enc',
      insurance: 'insurance_enc',
      emergencyContact: 'emergency_contact_enc',
    },
  },
  Appointment: { table: 'appointments', fields: { reason: 'reason_enc' } },
  WaitlistEntry: { table: 'waitlist_entries', fields: { note: 'note_enc' } },
  IntakeSubmission: { table: 'intake_submissions', fields: { answers: 'answers_enc' } },
  Document: { table: 'documents', fields: { fileName: 'file_name_enc' } },
  Encounter: { table: 'encounters', fields: { soap: 'soap_enc' } },
  VisitSummary: { table: 'visit_summaries', fields: { content: 'content_enc' } },
  RecallTask: { table: 'recall_tasks', fields: { note: 'note_enc' } },
  Thread: { table: 'threads', fields: { subject: 'subject_enc' } },
  MessageItem: { table: 'message_items', fields: { body: 'body_enc' } },
  OutboxMessage: { table: 'outbox_messages', fields: { to: 'to_enc' } },
  DeletionRequest: { table: 'deletion_requests', fields: { reason: 'reason_enc' } },
} as const;

export type EncryptedModel = keyof typeof ENCRYPTED_FIELDS;
export type EncryptedField<M extends EncryptedModel> =
  keyof (typeof ENCRYPTED_FIELDS)[M]['fields'] & string;

/** Plaintext property names of encrypted data, redacted from logs wherever they appear. */
export function sensitiveFieldNames(): string[] {
  const names = new Set<string>();
  for (const model of Object.values(ENCRYPTED_FIELDS)) {
    for (const field of Object.keys(model.fields)) names.add(field);
  }
  // Inputs that carry the same data under other names.
  for (const extra of [
    'password',
    'code',
    'token',
    'mfaToken',
    'secret',
    'answers',
    'signaturePng',
    'firstName',
    'lastName',
  ]) {
    names.add(extra);
  }
  return [...names];
}
