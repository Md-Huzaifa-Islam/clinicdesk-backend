# ClinicDesk: Patient Portal & Clinic Admin
> Build spec and PRD. Place this file in an empty repo as `SPEC.md`.
> Note: this is a portfolio demo built with HIPAA-aligned engineering practices. It is not a certified compliant product. State this in the README.

---

## 0. Prompts

### Master Prompt (paste into Claude Code)
```
You are a senior full-stack engineer experienced in healthcare software. Read SPEC.md in this repository completely before writing any code.

Build the entire ClinicDesk project exactly as specified, following the phases in section 12 (Build Plan) in order.

Rules:
- Do not ask me questions. When something is ambiguous, choose the simplest production-sensible option and record it in DECISIONS.md.
- After each phase: install, lint, typecheck, tests. Fix every failure before moving on. Append to PROGRESS.md.
- Security is the core of this project: role-based access, field-level encryption for sensitive data, immutable audit logging of every PHI read and write, session timeouts, and MFA. Prove access control with the tests in section 10.
- Email/SMS, video and payments use provider interfaces with mocks as defaults. Everything runs with `docker compose up` and zero API keys. All seed data is synthetic. Never use real patient data.
- Never commit secrets. Provide a documented .env.example.
- Finish with every item in section 13 and the README in section 14.

Start now with Phase 1.
```

### Resume Prompt
```
Read SPEC.md, PROGRESS.md and DECISIONS.md. Continue from the next unfinished phase in section 12 with the same rules.
```

---

## 1. Product Overview
**One-liner:** A patient portal and clinic admin system. Patients book appointments, complete intake forms, upload documents, message their care team and join video visits. Staff manage schedules, records and follow-ups, with every access audited.

**Portfolio story:** "Healthcare clients need more than features: they need access control, encryption and audit trails. ClinicDesk shows I build to that standard."

## 2. Tech Stack (fixed)
- **Web:** Next.js 15 App Router, TypeScript, Tailwind, shadcn/ui, React Hook Form + Zod, FullCalendar
- **API:** **NestJS** + Prisma + PostgreSQL 16
- **Auth:** email + password (argon2id), **TOTP MFA** (otplib) mandatory for staff and optional for patients, refresh rotation, 15-minute idle timeout with a warning modal
- **Encryption:** application-level AES-256-GCM envelope encryption for sensitive fields (DOB, phone, address, insurance id, clinical notes, message bodies) using a `KeyProvider` (env key in dev, KMS interface for prod). A deterministic blind index (HMAC) for searchable fields (email, phone).
- **Files:** S3-compatible (MinIO in compose). Pre-signed URLs with a 5-minute TTL. Server-side encryption. ClamAV scan container (mock passes if disabled).
- **Video:** `VideoProvider` with Daily.co or Mock (an embedded WebRTC peer demo page, or a placeholder room)
- **Notifications:** `NotifyProvider` (email/SMS) with mocks. Messages never contain PHI, only "You have a new message, log in to view."
- **Infra:** Docker Compose (postgres, minio, clamav optional, api, web), CI
- **Tests:** Jest + Supertest, Playwright

## 3. Roles & Access Matrix
| Capability | Patient | Front Desk | Provider (Doctor) | Clinic Admin |
|---|---|---|---|---|
| Own profile/appointments/messages | ✅ | - | - | - |
| Book/reschedule any appointment | own | ✅ | own schedule | ✅ |
| View patient demographics | own | ✅ | assigned patients | ✅ |
| View/write clinical notes | ❌ | ❌ | assigned patients | read-only |
| Upload/view documents | own | ✅ (non-clinical) | assigned patients | ✅ |
| Manage staff, services, hours | ❌ | ❌ | ❌ | ✅ |
| View audit log | own access history | ❌ | ❌ | ✅ |

A provider can access a patient only if they have a care relationship (an appointment with that patient in the past 12 months or upcoming, or an explicit assignment). Break-glass emergency access requires a typed reason and is flagged in the audit log.

## 4. Features

### 4.1 Patient Portal
- Sign up with email verification. Profile and demographics. Insurance info. Emergency contact.
- **Book appointment:**
  1. Choose service (in-person/telehealth).
  2. Choose provider or "first available".
  3. Pick a slot. The availability engine accounts for provider hours, breaks, duration, buffers and existing bookings, with no double booking enforced in the DB.
- Reschedule or cancel up to 24 h before (configurable policy).
- **Intake forms:** dynamic forms defined by the clinic (JSON schema) such as medical history, medications, allergies and consent signature (drawn signature canvas). Must be completed before the appointment, with a reminder.
- **Documents:** upload lab results and ID (PDF/JPG, 10 MB max); view documents shared by the clinic.
- **Secure messaging** with the care team: threads, attachments, read receipts.
- **Telehealth:** "Join visit" button active 10 minutes before the start; waiting room.
- **Visit summaries** shared by the provider after the visit.
- **My access history:** who accessed my record and when (from the audit log).

### 4.2 Staff Workspace
- **Front desk:** day/week calendar across providers, check-in, no-show marking, walk-in booking, patient search (blind index), waitlist.
- **Provider:**
  - Today's schedule.
  - Patient chart: demographics, intake answers, documents, past visits.
  - **SOAP note** editor with a draft/sign flow. A signed note is locked and amendments create versions.
  - Share a visit summary with the patient. Order follow-up (creates a recall task).
- **Admin:** staff management (invite, role, MFA status), services, hours, intake form builder (drag fields: text, select, checkbox, date, signature), policies (cancellation window, reminder timings), audit log viewer with filters and CSV export, basic analytics.

### 4.3 Automations
- Reminders 48 h and 2 h before the appointment (mock notify).
- Intake form reminder if incomplete 24 h before.
- No-show follow-up message. Recall tasks list ("follow up in 3 months").

### 4.4 Audit & Security (core)
- **Immutable `AuditEvent`** for every read and write of PHI resources: actor, role, patientId, resource, action, fields accessed, IP, user agent, timestamp, reason (break-glass).
- **Append-only:** the DB role has no UPDATE/DELETE on the audit table (enforced by grants and a trigger). Each row stores a hash of the previous row (hash chain), with a verify endpoint to detect tampering.
- Session idle timeout. MFA enforced for staff. Account lockout after 5 failed logins. Password policy.
- Security headers, CSRF protection for cookie auth, strict CORS, rate limits.
- Data export for a patient (their full record as JSON + PDFs) and account deletion request workflow (soft delete + admin approval).

### 4.5 Analytics (admin)
Appointments per day, no-show rate, utilization per provider, telehealth vs in-person, intake completion rate, average messages response time.

## 5. Data Model (Prisma)
```
User(id, emailBlindIdx unique, emailEnc, passwordHash, role[PATIENT,FRONT_DESK,PROVIDER,ADMIN], mfaSecretEnc, mfaEnabled, failedLogins, lockedUntil, lastActiveAt, deletedAt)
Patient(id, userId, firstName, lastName, dobEnc, phoneEnc, phoneBlindIdx, addressEnc, insuranceEnc, emergencyContactEnc, createdAt)
Provider(id, userId, displayName, specialty, bio) ; ProviderHours(providerId, weekday, start, end, breakStart, breakEnd)
Service(id, name, durationMin, bufferMin, mode[IN_PERSON,TELEHEALTH,BOTH], active)
Appointment(id, patientId, providerId, serviceId, startsAt, endsAt, mode, status[BOOKED,CHECKED_IN,COMPLETED,CANCELLED,NO_SHOW], videoRoomUrl, createdById)
  EXCLUDE constraint preventing overlapping BOOKED/CHECKED_IN appointments per provider
CareAssignment(providerId, patientId, createdAt, reason)
IntakeFormTemplate(id, name, schema jsonb, version, active) ; IntakeSubmission(id, appointmentId, patientId, templateVersion, answersEnc, signatureFileId, completedAt)
Document(id, patientId, uploadedById, category[LAB,ID,INSURANCE,CLINICAL,OTHER], fileKey, mime, size, scanStatus, sharedWithPatient bool, createdAt)
Encounter(id, appointmentId, providerId, patientId, status[DRAFT,SIGNED], soapEnc, signedAt, version, amendsId nullable)
VisitSummary(id, encounterId, contentEnc, sharedAt)
Thread(id, patientId, subject, createdAt) ; MessageItem(id, threadId, senderId, bodyEnc, attachmentDocId, readAt, createdAt)
RecallTask(id, patientId, providerId, dueDate, note, done)
AuditEvent(id bigserial, at, actorId, actorRole, patientId, resource, resourceId, action[READ,CREATE,UPDATE,DELETE,EXPORT,LOGIN,BREAK_GLASS], fields text[], ip, userAgent, reason, prevHash, hash)
Setting(key, value jsonb)
```

## 6. API (`/api/v1`, OpenAPI)
- Auth: signup, verify, login (+ `POST /auth/mfa/verify`), MFA setup, refresh, logout, forgot/reset
- Patient: `GET/PATCH /me/profile`, `GET /me/appointments`, `GET /availability`, `POST /appointments`, `PATCH /appointments/:id` (reschedule/cancel), `GET /me/intake/:appointmentId`, `POST /intake-submissions`, `GET/POST /me/documents`, `GET /documents/:id/url`, threads/messages endpoints, `GET /me/access-history`, `POST /me/export`, `POST /me/deletion-request`
- Staff: `GET /patients?q=`, `GET /patients/:id` (care check + audit), `POST /patients/:id/break-glass`, calendar `GET /appointments?from=&to=&providerId=`, `POST /appointments/:id/check-in|no-show`, encounters CRUD + `POST /encounters/:id/sign`, `POST /encounters/:id/amend`, `POST /visit-summaries`, recall tasks
- Admin: staff CRUD/invite, services, hours, intake templates, settings, `GET /audit?patientId=&actor=&action=&from=&to=`, `GET /audit/export.csv`, `GET /audit/verify-chain`, `GET /analytics`
- Video: `POST /appointments/:id/video-room`

## 7. Pages
**Patient:** `/`, `/signup`, `/login`, `/portal`, `/portal/book`, `/portal/appointments`, `/portal/intake/[id]`, `/portal/documents`, `/portal/messages`, `/portal/visit/[id]` (video), `/portal/privacy` (access history, export, delete)

**Staff:** `/staff/calendar`, `/staff/patients`, `/staff/patients/[id]` (chart tabs), `/staff/encounters/[id]`, `/staff/messages`, `/staff/recalls`

**Admin:** `/admin/staff`, `/admin/services`, `/admin/forms` (builder), `/admin/audit`, `/admin/analytics`, `/admin/settings`

**UI bar:** calm healthcare design (soft blue/green), accessible (WCAG AA, keyboard nav), mobile-first patient portal.

## 8. Non-Functional
- Every PHI endpoint passes through an `@AuditPhi()` interceptor. A missing decorator on a PHI route fails a test (meta-test scanning route metadata).
- Encrypted columns are never logged. A pino redaction list is enforced.
- Pre-signed URLs expire in 5 minutes. Downloads are audited.
- Idle timeout 15 minutes (staff) and 30 minutes (patient).

## 9. Seed / Demo Data (synthetic only)
`pnpm seed` using Faker:
- Clinic **"Riverside Family Health"**: 4 providers, 2 front desk, 1 admin. 120 patients, 600 appointments (past + upcoming), intake submissions, documents (generated sample PDFs), messages and signed encounters.
- **Logins:**
  - `patient@clinicdesk.dev`, `doctor@clinicdesk.dev`, `frontdesk@clinicdesk.dev`, `admin@clinicdesk.dev`, all `Demo1234!`.
  - MFA for staff demo accounts uses a fixed seeded TOTP secret documented in the README (dev only), with a "show current code" helper on the dev login page.

## 10. Testing Requirements
- **Access control matrix (mandatory):** a table-driven test that hits every PHI endpoint as each role, plus a provider without a care relationship, and asserts allow/deny against section 3. At least 60 cases.
- **Break-glass:** allowed with a reason, always audited with the BREAK_GLASS action.
- **Audit:**
  - Every PHI read creates an event (meta-test of route decorators).
  - The DB role cannot UPDATE/DELETE audit rows.
  - Tampering with a row makes `verify-chain` fail.
- **Encryption:** sensitive columns are unreadable in raw SQL. The blind-index search works.
- **Scheduling:** no double booking under concurrent requests, cancellation window enforced, DST correctness.
- Signed encounters are immutable, and an amend creates a new version.
- **Auth:** MFA required for staff, lockout after 5 failures, idle timeout.
- Playwright: patient books → completes intake with signature → doctor sees chart → signs note → shares summary → patient reads it → patient views access history.

## 11. Repo Structure
```
apps/web  apps/api  packages/shared (zod, permissions matrix, form schema types)
docs/architecture.md  docs/security.md (threat model, controls table)
docker-compose.yml  .env.example  .github/workflows/ci.yml
```

## 12. Build Plan
1. Scaffold monorepo, compose (postgres, minio), CI.
2. Prisma schema, migrations (exclusion constraint, audit grants/trigger), KeyProvider + field encryption + blind index, seed skeleton.
3. Auth with MFA, lockout, sessions/idle timeout, plus tests.
4. Permission matrix, care-relationship check, audit interceptor + hash chain, break-glass, plus the access-matrix test suite.
5. Scheduling engine + appointments, plus concurrency/DST tests.
6. Intake form templates + submissions + signature, documents with pre-signed URLs and scanning.
7. Messaging, encounters (SOAP, sign, amend), visit summaries, recall tasks.
8. Automations (reminders), video provider.
9. Web: patient portal.
10. Web: staff workspace and admin (form builder, audit viewer, analytics).
11. Privacy features (access history, export, deletion), Playwright, security docs, README.

## 13. Acceptance Checklist
- [ ] Runs with zero API keys, synthetic data only
- [ ] Access matrix suite at least 60 cases, all passing
- [ ] Every PHI access is audited, and the hash chain verifies (tamper test fails as expected)
- [ ] Sensitive fields encrypted at rest (shown in README with a raw SQL screenshot)
- [ ] No double booking. Signed notes are immutable.
- [ ] Patient can see their own access history
- [ ] `docs/security.md` lists the controls implemented and what would be needed for real HIPAA compliance (BAA, hosting, etc.)
- [ ] CI green. README complete.

## 14. Portfolio Deliverables
**README:** screenshots of the patient portal and provider chart, mermaid architecture, a "Security controls" table (control → implementation → test), and the compliance disclaimer.

**Upwork title:** `ClinicDesk: Patient Portal & Telehealth Platform | Next.js, NestJS, PostgreSQL, Audit Logging, Encryption`

**Case study:**
> **Problem:** Clinics need a modern portal for booking, intake, messaging and telehealth, but healthcare software must protect patient data and prove who accessed it.
> **Approach:** Role- and relationship-based access control, field-level encryption with blind indexes, an append-only hash-chained audit log, MFA and session controls, and a full booking/intake/SOAP workflow.
> **Result:** __ automated access-control tests across 5 roles, 100% of PHI endpoints audited (enforced by tests), and tamper-evident logs, all while staying easy to use for patients on mobile.

**Loom script (90 s):** patient books telehealth → fills intake with signature → doctor's calendar → opens chart → writes and signs SOAP → shares summary → patient reads it → patient's "who accessed my record" page → admin audit log + chain verification.
