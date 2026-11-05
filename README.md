# ClinicDesk — backend

Patient portal and clinic admin API for the fictional **Riverside Family Health**: booking, intake forms with signatures, documents, secure messaging, telehealth, SOAP notes and visit summaries — built around access control, field-level encryption and a tamper-evident audit log.

> **Disclaimer.** ClinicDesk is a portfolio demo built with HIPAA-aligned engineering practices. It is **not** a certified HIPAA-compliant product and has not been audited. All data is synthetic (Faker). See [`docs/security.md`](docs/security.md) for what a real deployment would still need (BAAs, hosting, KMS, policies).

Companion repo: [`clinicdesk-frontend`](https://github.com/Md-Huzaifa-Islam/clinicdesk-frontend) (Next.js 15 portal, staff workspace, admin).

| | |
|---|---|
| ![Patient portal](docs/screenshots/portal-home.png) | ![Provider chart](docs/screenshots/chart-overview.png) |
| ![Audit log with chain verification](docs/screenshots/admin-audit.png) | ![Patient access history](docs/screenshots/portal-access-history.png) |

## Results

- **342 automated access-control cases** (57 PHI endpoints × patient, other patient, front desk, provider with and without a care relationship, admin), all passing; 454 backend tests in total.
- **100 % of PHI routes audited, enforced by a test**: 58 routes carry `@AuditPhi`, 41 carry `@NotPhi(reason)`, and a meta-test fails on any unannotated route. Every PHI read is checked to write an event; if the audit write fails, the data is not returned.
- **Tamper-evident log**: append-only by grants *and* triggers; a SHA-256 hash chain detects an edited or deleted row (tested).
- **19 sensitive columns in 14 tables encrypted** with AES-256-GCM envelope keys (local KEK or AWS KMS), each ciphertext bound to its row; email, phone and DOB stay searchable through HMAC blind indexes.
- **No double booking**: Postgres exclusion constraints (buffers included) + per-provider advisory locks; 10 concurrent requests for one slot → exactly 1 booking.
- **Signed notes are immutable** — the API refuses and a DB trigger refuses even the schema owner; amendments are new versions.

![Raw SQL: ciphertext at rest, append-only audit](docs/screenshots/raw-sql.png)

## Security controls

| Control | Implementation | Test |
|---|---|---|
| Relationship-based access | Spec §3 matrix in a guard + `AccessService` (own record / care relationship in the past 12 months or upcoming / assignment / break-glass) | `test/access-matrix.e2e-spec.ts` (342 cases) |
| Break-glass | Providers only, typed reason, 60 minutes, `BREAK_GLASS` event, reason on every access, shown to the patient | `test/audit.e2e-spec.ts` |
| Audit every PHI access | `@AuditPhi` interceptor (fail closed), per-patient events, DENIED attempts | route meta-test, "every PHI read is audited" |
| Append-only + hash chain | `SELECT/INSERT` grants only, `BEFORE UPDATE/DELETE/TRUNCATE` triggers, `GET /audit/verify-chain` | grants, triggers, tamper and delete tests |
| Field encryption | AES-256-GCM, envelope data keys, row-bound AAD, rotation | `src/crypto/crypto.spec.ts`, raw-SQL test |
| Blind-index search | HMAC-SHA256 on email, phone, DOB | `test/records.e2e-spec.ts` |
| Files | Magic bytes, 10 MB, ClamAV/mock (EICAR), MinIO SSE, 5-minute pre-signed URLs, audited downloads | `test/records.e2e-spec.ts` |
| MFA, lockout, sessions | TOTP mandatory for staff, 5-failure lockout, 15/30-minute server-side idle timeout, rotating refresh + reuse detection, CSRF double-submit | `test/auth.e2e-spec.ts` |
| Rate limits | Strict per-IP limit on credential endpoints only | `test/rate-limit.e2e-spec.ts` |
| PHI-free notifications, no PHI in logs | Fixed templates; pino redaction generated from the encrypted-field registry | `test/workflows.e2e-spec.ts`, `test/records.e2e-spec.ts` |

Full threat model and the HIPAA gap list: [`docs/security.md`](docs/security.md). Architecture and request flow: [`docs/architecture.md`](docs/architecture.md).

## Stack

NestJS 11 · Prisma 6 · PostgreSQL 16 (`btree_gist`) · MinIO (S3, SSE) · optional ClamAV · otplib · Luxon · pino · Jest + Supertest · Docker Compose · GitHub Actions.

## Run it

Requires Docker. Everything runs with **zero third-party keys** (mock email/SMS, mock video, mock scanner).

```bash
docker compose up -d --build --wait     # postgres :5455, minio :9055/:9056, api :4070, worker
pnpm seed                               # Riverside Family Health demo data (~12 s)
```

Then start the frontend repo (`docker compose up -d --build --wait` there) and open http://localhost:3070.

| Login (password `Demo1234!`) | Role |
|---|---|
| `patient@clinicdesk.dev` | Patient (Jordan Rivera) — no MFA |
| `doctor@clinicdesk.dev` | Provider (Dr. Maya Patel) |
| `frontdesk@clinicdesk.dev` | Front desk |
| `admin@clinicdesk.dev` | Clinic admin |

Staff accounts require TOTP. All seeded staff share the **dev-only** secret `JBSWY3DPEHPK3PXPCLINICDESKDEMO22` (add it to an authenticator app), and the login page shows the current code for seeded accounts while `ENABLE_DEV_TOOLS=true`. Other seeded staff: `okafor@`, `alvarez@`, `brooks@`, `frontdesk2@clinicdesk.dev`.

- OpenAPI: http://localhost:4070/api/docs
- Dev outbox (mock email/SMS): http://localhost:3070/dev/outbox
- MinIO console: http://localhost:9056 (`clinicdesk` / `clinicdesk-minio-secret`)
- Real malware scanning: `docker compose --profile clamav up -d` and `SCANNER=clamav`
- Rotate the data-encryption key: `pnpm keys:rotate`

The seed: 4 providers, 2 front desk, 1 admin, 120 patients, 600 appointments placed by the availability engine (450 past, 150 upcoming), ~900 intake submissions, ~400 signed notes, ~290 shared summaries, lab PDFs in MinIO, 71 message threads, a break-glass story and ~4,700 audit events in a verified chain.

## Configuration

Every variable is documented in [`.env.example`](.env.example). The compose defaults for `MASTER_KEY`, `BLIND_INDEX_KEY` and `JWT_ACCESS_SECRET` are published dev values: the API logs a warning and `/api/v1/health/ready` reports `devKeys: true` until you set your own; in `APP_MODE=production` the API refuses to start with them (see [Deploying for real](#deploying-for-real)). Providers switch on when their keys are present: `SMTP_URL` (email), `TWILIO_*` (SMS), `DAILY_API_KEY` (video), `KEY_PROVIDER=kms` + `KMS_KEY_ID` (AWS KMS).

## Deploying for real

The default compose file is a zero-config **demo**: it falls back to published dev keys and turns
on dev tools. For anything holding real data use the production override:

```bash
# MASTER_KEY / BLIND_INDEX_KEY: openssl rand -base64 32 · JWT_ACCESS_SECRET: openssl rand -base64 48
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build --wait
```

It sets `APP_MODE=production`, in which the API and worker **refuse to start** if any secret
equals a published default (JWT secret, master key, blind-index key, DB and MinIO passwords),
if dev tools are on, if cookies are not `Secure`, or if `APP_URL` is not https. Compose itself
fails fast when a required secret is missing. No host port is published;
`/health/ready` reports reachability only; `pnpm seed` refuses to run (it truncates every table,
the audit log included). The image defaults to production mode whenever `NODE_ENV=production`
and `APP_MODE` is unset, so running it outside this compose project is strict too.

For downloads, MinIO joins an external Docker network named `proxy`
(`docker network create proxy`) as `clinicdesk-minio`, where your TLS reverse proxy serves
pre-signed downloads from the `S3_PUBLIC_ENDPOINT` hostname. The public demo runs this override
with `APP_MODE=demo` and `ENABLE_DEV_TOOLS=true` in `.env` (real secrets still required) so the
seed and the demo TOTP helper work; in that mode seeded `@clinicdesk.dev` accounts get no
password-reset links, because the dev outbox is public.

Still yours to provide: TLS termination in front of the API, web app and S3 port, backups of
the Postgres and MinIO volumes, and the items in [`docs/security.md`](docs/security.md).
Migrations run on API start (`prisma migrate deploy`, forward-only); roll back by redeploying
the previous image only when no new migration ran, otherwise restore from backup.

## Tests

```bash
docker compose up -d postgres minio     # tests use DB clinicdesk_test and bucket clinicdesk-test
pnpm install && pnpm test               # 454 tests: unit + e2e against real Postgres and MinIO
pnpm lint && pnpm typecheck
```

For the frontend's Playwright suite against this stack, add `AUTH_RATE_LIMIT_PER_MINUTE=1000` to `.env` (as CI does): it signs in many times a minute from one IP.

## Repository layout

```
src/            NestJS modules (see docs/architecture.md); src/shared = matrix + schemas (copied to the frontend)
src/seed/       demo data
prisma/         schema, migrations (exclusion constraints, audit triggers, signed-note lock), grants.sql
test/           e2e suites (access matrix, audit, auth, scheduling, records, workflows, rate limit)
docs/           architecture.md, security.md, portfolio.md, screenshots
```

`DECISIONS.md` records every design choice; `PROGRESS.md` the build log; `docs/CHECKLIST.md` the phase checklist.
