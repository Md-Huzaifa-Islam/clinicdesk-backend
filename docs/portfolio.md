# ClinicDesk — portfolio material

Everything here is real and measured on the seeded demo, except the items marked **TODO (owner)**, which need accounts, keys or recordings.

## Upwork title

ClinicDesk: Patient Portal & Telehealth Platform | Next.js, NestJS, PostgreSQL, Audit Logging, Encryption

## Live demo

**https://clinicdesk.huzaifaswe.com** (password `Demo1234!` for every account): `patient@clinicdesk.dev`, `doctor@clinicdesk.dev`, `frontdesk@clinicdesk.dev`, `admin@clinicdesk.dev` (staff MFA: use the login page's demo TOTP helper).

Runs on the owner's VPS with seeded demo data and mock providers (no real SMS, email, payments or LLM calls), and the demo data resets nightly.

## Case study

**Problem.** Clinics need a modern portal for booking, intake, messaging and telehealth, but healthcare software must protect patient data and prove who accessed it.

**Approach.** Role- and relationship-based access control (a provider only sees patients they treat, with an audited "break-glass" for emergencies), field-level AES-256-GCM encryption with searchable blind indexes, an append-only hash-chained audit log, mandatory MFA for staff with server-enforced idle timeouts, and a complete booking → intake (with signature) → SOAP note → visit summary workflow.

**Result.** **342** automated access-control tests across patients, front desk, providers (with and without a care relationship) and admins; **100%** of the 58 PHI endpoints audited, enforced by a test that fails on any unannotated route; a tamper-evident log whose chain check catches an edited or deleted row; double booking impossible (10 concurrent requests → 1 booking); and a mobile-first patient portal that books, signs forms and joins video visits.

Measured with `pnpm test` (454 backend tests) and Playwright (the spec's patient → doctor → patient journey) on the seeded Docker stack.

## Loom script (90 s)

1. **Patient (phone width)**: Book → Follow-up visit → Video → Dr. Maya Patel → pick a slot → confirm.
2. **Complete forms**: medical history, consent with a drawn signature, telehealth consent.
3. **Doctor** signs in (TOTP), **Calendar** → the new visit → **Open chart** → Intake tab shows the answers.
4. **Visit note**: write the SOAP, **Sign note** (locked) → **Share with patient**.
5. **Patient**: Home → New visit summary → read it.
6. **Privacy** → "Who accessed my record": Dr. Patel's views, flagged emergency access if any.
7. **Admin** → Audit log → **Verify chain** ("Chain intact: N events") → "Break-glass only".
8. (Optional) Terminal: `docs/screenshots/raw-sql.png` query — ciphertext in the database, UPDATE on the audit table refused.

## Screenshots (real, from the seeded demo)

- Frontend repo `docs/screenshots/` (light and `*-dark.png`): `landing`, `login`, `login-mfa`, `portal-home`, `portal-book-slots`, `portal-appointments`, `portal-intake`, `portal-summary`, `portal-messages`, `portal-documents`, `portal-access-history`, `mobile-portal-home`, `mobile-portal-book`, `mobile-portal-privacy`, `staff-calendar`, `staff-calendar-provider`, `staff-appointment-panel`, `staff-patients`, `chart-overview`, `chart-intake`, `chart-break-glass`, `encounter-signed`, `staff-recalls`, `staff-waitlist`, `staff-messages`, `admin-audit`, `admin-audit-break-glass`, `admin-analytics`, `admin-staff`, `admin-services`, `admin-forms`, `admin-requests`, `admin-settings` (`node scripts/screenshots.mjs`).
- This repo `docs/screenshots/raw-sql.png`: real `psql` output against the seeded database.

## TODO (owner)

| Item | Where it goes | Status |
|---|---|---|
| Live demo URL | here | Done (2026-11-06): https://clinicdesk.huzaifaswe.com |
| Loom video URL (script above) | here + Upwork | TODO (owner) |
| Hero GIF: phone booking → signature → doctor signs → patient's access history | `clinicdesk-frontend/docs/hero.gif`, top of both READMEs | TODO (owner) |
| Daily.co API key (real video calls instead of the mock room) | backend `.env`: `DAILY_API_KEY`, `DAILY_DOMAIN` | TODO (owner) |
| SMTP and/or Twilio credentials (real reminders) | backend `.env`: `SMTP_URL`; `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | TODO (owner) |
| AWS KMS key (KMS-wrapped data keys) | backend `.env`: `KEY_PROVIDER=kms`, `KMS_KEY_ID`, `AWS_REGION` + AWS credentials | TODO (owner) |
| Production secrets for a public demo | backend `.env`: own `MASTER_KEY`, `BLIND_INDEX_KEY`, `JWT_ACCESS_SECRET`; `ENABLE_DEV_TOOLS` stays `true` only for the public demo logins | TODO (owner) |
| Frontend CI e2e on private repos | frontend repo: secret `BACKEND_REPO_TOKEN` + variable `E2E_WITH_TOKEN=true` | TODO (owner) |
| Repo visibility (public for the portfolio) | GitHub settings, both repos | TODO (owner) |
