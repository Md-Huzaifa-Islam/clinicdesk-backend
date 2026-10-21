# Progress

Phases follow `docs/CHECKLIST.md` (spec §12, with the web phases in the frontend repo). Each entry: what was done, how it was verified, what's next.

## Phases 1–3 — Scaffold, schema & encryption, auth (2026-10-21)

- Done: NestJS 11 API + automations worker (one image), compose (Postgres 16, MinIO with SSE-S3, optional ClamAV, API, worker) on `clinicdesk-net`, CI (lint, typecheck, tests with Postgres + MinIO, Docker build + stack boot). Prisma schema (spec §5 + sessions, data keys, break-glass grants, waitlist, reminder log, outbox, deletion requests); migration with two exclusion constraints (provider incl. buffer, patient), append-only audit triggers, signed-encounter lock trigger, one-active-data-key index; `prisma/grants.sql` (app role: SELECT/INSERT only on `audit_events`). Envelope AES-256-GCM (local KEK or AWS KMS) with row-bound AAD, blind indexes, field registry feeding pino redaction. Auth: patient sign-up with verification, argon2id, TOTP MFA (mandatory staff enrolment, replay protection), lockout, server-side idle timeout (15/30 min, background requests excluded, keepalive), rotating refresh tokens with reuse detection and CSRF double-submit.
- Verified: `docker compose up -d --wait` → all four services healthy, `/health/ready` ok, security headers present; 10 crypto unit tests (AAD swap, tamper, rotation across processes, KMS request shape) + 18 auth e2e tests.
- Found & fixed: the official `minio/minio` image is gone from Docker Hub and quay.io (now `pgsty/minio`, a maintained community build, pinned); otplib's ESM-only deps needed a Jest transform; the lockout SQL passed bigint to `make_interval` (500 → cast); attempts on a locked account weren't audited.
- Next: phase 4 — patients API, access matrix suite, audit tests.
