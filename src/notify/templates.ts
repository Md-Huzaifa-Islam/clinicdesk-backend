/**
 * Every notification ClinicDesk sends. None of them take patient data as input: the only
 * variable is a link (with a one-time token for account flows). Email and SMS can be read
 * by anyone holding the phone, so they only ever say "log in to view".
 */
export interface Template {
  subject: string;
  body: string;
}

const CLINIC = 'Riverside Family Health';
const LOGIN = 'Log in to the patient portal to view it.';

export const TEMPLATES = {
  verifyEmail: {
    subject: `Confirm your ${CLINIC} portal account`,
    body: 'Confirm your email address to finish setting up your patient portal account. The link expires in 48 hours.',
  },
  accountExists: {
    subject: `Your ${CLINIC} portal account`,
    body: 'Someone tried to create a portal account with this email address, but one already exists. If it was you, sign in or reset your password.',
  },
  resetPassword: {
    subject: 'Reset your password',
    body: 'Use the link to choose a new password. It expires in 1 hour. If you did not ask for this, ignore this email.',
  },
  staffInvite: {
    subject: `You're invited to ${CLINIC} ClinicDesk`,
    body: 'You have been invited to the ClinicDesk staff workspace. Use the link to set your password and two-factor authentication. It expires in 72 hours.',
  },
  newMessage: {
    subject: `New message from ${CLINIC}`,
    body: `You have a new secure message. ${LOGIN}`,
  },
  newPatientMessage: {
    subject: 'New patient message',
    body: 'A patient sent a new secure message. Log in to ClinicDesk to view it.',
  },
  appointmentBooked: {
    subject: `Appointment confirmed at ${CLINIC}`,
    body: `Your appointment is booked. ${LOGIN}`,
  },
  appointmentChanged: {
    subject: `Your appointment at ${CLINIC} changed`,
    body: `An appointment of yours was changed or cancelled. ${LOGIN}`,
  },
  appointmentReminder: {
    subject: `Upcoming appointment at ${CLINIC}`,
    body: `You have an appointment coming up. ${LOGIN}`,
  },
  intakeReminder: {
    subject: 'Please complete your intake forms',
    body: 'You have forms to complete before your upcoming visit. Log in to the patient portal to fill them in.',
  },
  noShowFollowUp: {
    subject: `We missed you at ${CLINIC}`,
    body: 'It looks like you missed a recent appointment. Log in to the patient portal to book a new time.',
  },
  recallDue: {
    subject: `Time for your follow-up at ${CLINIC}`,
    body: 'Your care team asked us to remind you to book a follow-up visit. Log in to the patient portal to book.',
  },
  visitSummaryShared: {
    subject: 'Your visit summary is ready',
    body: `Your care team shared a visit summary. ${LOGIN}`,
  },
  documentShared: {
    subject: 'A new document is available',
    body: `Your care team shared a document with you. ${LOGIN}`,
  },
  waitlistSlotOpen: {
    subject: 'Waitlist: a slot opened',
    body: 'An appointment slot opened that matches a waitlist entry. Log in to ClinicDesk to review the waitlist.',
  },
  deletionDecided: {
    subject: 'Your account deletion request',
    body: `Your account deletion request has been reviewed. ${LOGIN}`,
  },
} as const satisfies Record<string, Template>;

export type TemplateKind = keyof typeof TEMPLATES;
