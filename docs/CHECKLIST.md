# ClinicDesk Backend — Checklist

Spec: `requirements/PROJECT_REQUIREMENTS.md`. This repo holds the NestJS API, the automations
worker, the seed and the compose stack. Companion repo: `clinicdesk-frontend`.
Legend: `[ ]` pending · `[~]` in progress · `[x]` done & verified · `[!]` blocked.

### Phase 1 — Scaffold, compose, CI
- [x] NestJS 11 API (health/ready, OpenAPI at `/api/docs`, error envelope, pino with redaction, helmet, strict CORS, throttling)
- [x] Compose: postgres 16, minio (+ bucket init, SSE), clamav (profile), api, worker; network `clinicdesk-net`
- [x] Dockerfile (multi-stage, non-root, healthcheck), `.env.example`
- [x] CI: lint, typecheck, tests with Postgres + MinIO, build, docker build

### Phase 2 — Schema, encryption, blind index
- [x] Prisma schema (spec §5 + sessions, data keys, break-glass grants, waitlist, reminder log, outbox, deletion requests, tokens)
- [x] Migrations: btree_gist exclusion constraint, audit grants + triggers, signed-encounter lock trigger, app role grants
- [x] KeyProvider (local + AWS KMS), AES-256-GCM envelope encryption with row-bound AAD, key rotation script
- [x] Blind index (email, phone, DOB); encrypted-field registry feeding pino redaction
- [~] Tests: raw SQL unreadable, AAD swap fails, rotation, blind-index search (unit tests done; raw-SQL + search e2e with the patient API)

### Phase 3 — Auth
- [x] Signup + e-mail verification (patients), login, refresh rotation, logout, forgot/reset, CSRF double-submit
- [x] TOTP MFA: setup/enable/verify, mandatory for staff, optional for patients, replay protection
- [x] Lockout after 5 failures, password policy, server-side idle timeout (15/30 min) + keepalive
- [x] Tests: MFA required for staff, lockout, idle timeout, refresh reuse, CSRF

### Phase 4 — Access control & audit
- [ ] Capability matrix + care-relationship check + break-glass
- [ ] `@AuditPhi` / `@NotPhi`, AuditContext, interceptor (fail closed), hash chain, verify endpoint, denied attempts
- [ ] Tests: access matrix ≥ 60 cases, break-glass, route meta-test, every PHI read audited, DB role can't UPDATE/DELETE audit rows, tamper → verify fails

### Phase 5 — Scheduling
- [ ] Services, provider hours, availability engine (hours, breaks, duration, buffers, bookings, tz)
- [ ] Book (incl. first available), reschedule, cancel (window), check-in, no-show, walk-in, calendar, waitlist
- [ ] Tests: concurrent booking → 1 winner, buffers, cancellation window, DST days

### Phase 6 — Intake & documents
- [ ] Intake templates (versioned) + submissions + signature
- [ ] Documents: upload (magic bytes, 10 MB), MinIO SSE, scan (mock/ClamAV), pre-signed 5-min URLs, sharing
- [ ] Tests

### Phase 7 — Messaging & clinical
- [ ] Threads, messages, attachments, read receipts, PHI-free notifications
- [ ] Encounters (SOAP draft/sign/amend), visit summaries, recall tasks
- [ ] Tests: signed immutable (API + DB trigger), amend versions

### Phase 8 — Automations & video
- [ ] Worker: 48 h / 2 h reminders, intake reminder, no-show follow-up, recall due (idempotent)
- [ ] VideoProvider: mock + Daily.co; join window; presence
- [ ] Tests

### Phase 9 — Admin, privacy, seed
- [ ] Staff (invite, role, MFA status, deactivate), services, hours, templates, settings, analytics, audit list/CSV
- [ ] Access history, export ZIP, deletion request workflow
- [ ] Seed: Riverside Family Health, 4 providers, 2 front desk, 1 admin, 120 patients, 600 appointments, intakes, PDFs, messages, signed encounters

### Phase 10 — Docs & final verification
- [ ] README (security controls table, mermaid, raw-SQL screenshot, disclaimer), `docs/architecture.md`, `docs/security.md`, `docs/portfolio.md`
- [ ] Clean-room run from fresh clones; CI green
