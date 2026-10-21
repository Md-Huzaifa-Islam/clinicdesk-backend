# ClinicDesk security

> ClinicDesk is a portfolio demo built with HIPAA-aligned engineering practices. It is **not** a certified HIPAA-compliant product, it has not been audited, and all of its data is synthetic. The last section lists what a real deployment would still need.

## What we protect

| Asset | Where it lives | Main risk |
|---|---|---|
| Patient demographics (DOB, phone, address, insurance, emergency contact) | `patients` (encrypted columns) | Disclosure from a stolen backup or SQL access |
| Clinical content (intake answers, SOAP notes, visit summaries, recall notes, messages) | 9 encrypted columns | Disclosure; silent alteration of a signed note |
| Documents (labs, ID, insurance cards, signatures) | MinIO, SSE-S3 | Long-lived links, malware uploads |
| Who-saw-what evidence | `audit_events` | Deletion or editing to hide access |
| Accounts and sessions | `users`, `sessions`, cookies | Credential stuffing, session theft, unattended workstations |

## Threat model (STRIDE, condensed)

| Threat | Example | Mitigation | Test |
|---|---|---|---|
| Spoofing | Password spraying a staff account | argon2id, 5-failure lockout (password **or** MFA), per-IP limit on credential endpoints, mandatory TOTP for staff | `auth.e2e-spec.ts` lockout, MFA; `rate-limit.e2e-spec.ts` |
| Spoofing | Faking the client IP to dodge the limit or pollute the audit trail | Web proxy drops client `X-Forwarded-For`; API trusts exactly one hop | Manual check with a spoofed header (see PROGRESS) |
| Tampering | Editing a signed SOAP note | API refuses (409); DB trigger refuses even the schema owner; amendments are new rows | `workflows.e2e-spec.ts` "SOAP notes" |
| Tampering | Moving a ciphertext into another patient's row | AES-GCM AAD = `model.field.rowId` | `crypto.spec.ts`, `records.e2e-spec.ts` |
| Repudiation | Deleting audit rows after snooping | App role has no UPDATE/DELETE/TRUNCATE; triggers block the owner; hash chain detects superuser edits | `audit.e2e-spec.ts` grants, triggers, tamper, delete |
| Information disclosure | Provider browsing patients they don't treat | Care-relationship check on every patient-scoped call; break-glass with reason, 60 min, flagged | `access-matrix.e2e-spec.ts` (342 cases), break-glass test |
| Information disclosure | Database dump / backup leak | Field-level AES-256-GCM (envelope keys), HMAC blind indexes for search | Raw-SQL test over every registered column; `docs/screenshots/raw-sql.png` |
| Information disclosure | PHI in email/SMS or logs | Fixed PHI-free notification templates; pino redaction generated from the encrypted-field registry; URLs logged without query strings | Notification tests; redaction list test |
| Information disclosure | Leaked document link | Pre-signed URLs expire after 5 minutes and are minted per click, each an audited read | `records.e2e-spec.ts` documents |
| Denial of service | Booking storms on one slot | Exclusion constraints, advisory locks per provider/patient, deadlock retry → clean 409 | 10 concurrent bookings → 1 winner |
| Elevation of privilege | Patient calling staff routes with their own scope | `@StaffOnly` on staff controllers; capability matrix in a guard; patient-level checks in services | Access matrix |
| Elevation of privilege | CSRF against the cookie-authenticated refresh | Refresh cookie `SameSite=Strict`, path-scoped, plus double-submit token | `auth.e2e-spec.ts` CSRF |

## Controls implemented

| Control | Implementation | Verified by |
|---|---|---|
| Role- and relationship-based access | Capability matrix (spec §3, `src/shared/permissions.ts`) in `CapabilityGuard`; `AccessService` checks own record, care relationship (appointment in the past 12 months or upcoming, assignment) or a live break-glass grant | 342-case table test (57 endpoints × 6 actors, incl. a provider without a care relationship) |
| Break-glass | Providers only, typed reason ≥ 15 chars, 60-minute grant, `BREAK_GLASS` event, every access during the grant carries the reason, patient sees it flagged | `audit.e2e-spec.ts` |
| Audit every PHI access | 58 routes carry `@AuditPhi`, 41 `@NotPhi(reason)`; meta-test fails on an unannotated route; services record the patients they touch; one event per patient on list endpoints; denied attempts recorded too | Route meta-test; "every PHI read is audited" (14 reads) |
| Fail-closed audit | Events are written before the response leaves; a failed write turns into a 500 without the data | Fail-closed test |
| Append-only audit | `GRANT SELECT, INSERT` only for `clinicdesk_app`; `BEFORE UPDATE/DELETE/TRUNCATE` triggers raise for every role | Grants + trigger tests |
| Tamper evidence | `hash = sha256(prev_hash ‖ canonical row)`, appends serialised by an advisory lock; `GET /audit/verify-chain` reports the first broken row; UI shows the head hash to keep off-box | Modified-row and deleted-row tests; 25 concurrent writers |
| Encryption at rest (fields) | AES-256-GCM, data keys wrapped by a `KeyProvider` (env KEK or AWS KMS), row-bound AAD, lazy key rotation (`pnpm keys:rotate`); 19 columns in 14 tables | Unit tests (tamper, AAD, rotation, KMS shape), raw-SQL check |
| Searchable encryption | HMAC-SHA256 blind indexes (separate key) on email, phone, DOB; names stay plaintext for sorting (spec model) | Blind-index search test |
| Encryption at rest (files) | MinIO SSE-S3 (`ServerSideEncryption: AES256`) | `HeadObject` reports `AES256` in tests |
| File safety | Magic-byte type check (PDF/JPEG/PNG), 10 MB limit, malware scan (ClamAV or mock that flags EICAR), infected files never stored | Documents tests |
| Short-lived file links | 5-minute pre-signed URLs, signed for the public endpoint, audited | `X-Amz-Expires=300` assertion; download works |
| MFA | TOTP (otplib), mandatory enrolment for staff before any session, optional for patients, single use per time step | MFA tests |
| Lockout and password policy | 5 consecutive failures → 15-minute lock; ≥ 8 chars with letter, digit, symbol, not common | Lockout + policy tests |
| Session controls | 5-minute JWT + server session row; 15-min (staff) / 30-min (patient) idle timeout enforced by the API, warning modal in the UI; polling doesn't count as activity; rotating refresh with reuse detection; logout, deactivation and MFA reset end sessions at once | Idle, refresh, logout, deactivation tests; frontend unit tests |
| CSRF | Bearer access tokens; refresh/logout need the double-submit `x-csrf-token` | CSRF test |
| Rate limits | Per-IP strict limit on credential/email endpoints, generous default elsewhere; refresh deliberately excluded | `rate-limit.e2e-spec.ts` |
| Security headers | API: helmet with `default-src 'none'`, HSTS, `no-referrer`, `frame-ancestors 'none'`, `Cache-Control: no-store`. Web: CSP (no third-party scripts), `X-Frame-Options: DENY`, `Permissions-Policy` (camera/mic self only) | Header check on boot |
| Strict CORS | Allowlist (`CORS_ORIGINS`); the web app is same-origin through its proxy | Config |
| Minimum-necessary views | Front desk never receives intake answers, notes or summaries; only non-clinical documents; analytics are aggregates | Access matrix |
| PHI-free notifications | Every email/SMS is a fixed template ("log in to view"); bodies checked for names, DOBs and clinical words | Messaging + notification tests |
| No PHI in logs | Pino redaction list generated from the encrypted-field registry, auth headers and cookies redacted, request URLs logged without query strings, Prisma error text truncated | Redaction test |
| Patient rights | Access history (own record, others' access only), ZIP export (JSON + documents + summary PDFs, audited `EXPORT`), deletion request with admin approval (soft delete, sessions revoked, future visits cancelled, record retained) | Privacy tests, Playwright journey |
| Least-privilege DB | API runs as `clinicdesk_app` (no superuser, owns nothing); migrations, seed and key rotation use the owner | Grants test |
| Secrets | `.env` never committed; compose defaults are published dev-only keys and the API logs a loud warning and reports `devKeys: true` on `/health/ready` | Startup log |

## Known limitations (deliberate, documented)

- **Tail truncation of the audit log** can't be detected by the chain alone; export the head hash (shown on the audit page and by `verify-chain`) to WORM storage or a ticket on a schedule.
- **Names are plaintext** (spec §5 model) so the front desk can sort and prefix-search; everything else that identifies a patient is encrypted.
- **Blind indexes leak equality** (two patients with the same DOB share an index value). Acceptable for exact-match search; don't add blind indexes to low-cardinality fields.
- **Key rotation is lazy**: new and updated values use the new data key, old values keep their key until rewritten.
- **The mock video room** doesn't transmit media; real calls need the Daily.co provider (BAA available from the vendor).
- **The dev tools** (`/dev/outbox`, `/dev/totp`) must be off (`ENABLE_DEV_TOOLS=false`) anywhere real.

## What real HIPAA compliance would still need

| Area | Needed |
|---|---|
| Business Associate Agreements | With the hosting provider (AWS/GCP/Azure HIPAA-eligible services), email/SMS (e.g. a BAA-covered SMTP/Twilio plan), video (Daily.co BAA), backups and monitoring vendors |
| Hosting | HIPAA-eligible managed Postgres with encryption and PITR, S3 with SSE-KMS + bucket policies, private networking, TLS everywhere (`COOKIE_SECURE=true`, HSTS preload), WAF |
| Key management | `KEY_PROVIDER=kms` with a customer-managed key, key policies, rotation schedule, separate keys per environment; blind-index key in a secrets manager |
| Administrative safeguards | Risk analysis, security officer, workforce training, sanction policy, access reviews (the staff page and audit log support them), incident response and breach notification procedures |
| Audit operations | Ship audit events to WORM storage / SIEM, alerts on break-glass and denied bursts, periodic chain verification with head hashes stored off-box, 6-year retention |
| Contingency | Backups with tested restores, disaster recovery plan, emergency-mode operation |
| Identity | SSO/SAML for staff, hardware keys (WebAuthn) for admins, device management for clinic workstations |
| Patient communications | Consent for email/SMS reminders, Notice of Privacy Practices, verified identity for exports and deletion (the demo trusts the logged-in session) |
| Data lifecycle | Retention schedules per record type, legal hold, secure deletion of exports (they live in `exports/` and should get a lifecycle rule) |
| Testing | Independent penetration test, dependency and container scanning in CI, DAST |
