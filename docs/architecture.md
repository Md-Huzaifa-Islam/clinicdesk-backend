# ClinicDesk architecture

## Containers

```mermaid
flowchart LR
  subgraph Browser
    P[Patient portal<br/>mobile-first]
    S[Staff workspace<br/>and admin]
  end
  subgraph web["clinicdesk-frontend (Next.js 15, :3070)"]
    MW[middleware:<br/>drop client X-Forwarded-For]
    PX["/api/v1/* route-handler proxy"]
  end
  subgraph backend["clinicdesk-backend compose (clinicdesk-net)"]
    API["NestJS API (:4070)<br/>guards → services → audit interceptor"]
    W["worker<br/>reminders, intake nudges,<br/>no-shows, recalls"]
    PG[("Postgres 16<br/>clinicdesk_app role")]
    MN[("MinIO<br/>SSE-S3")]
    AV["ClamAV<br/>(profile)"]
  end
  P & S -->|same origin, cookies SameSite=Strict| MW --> PX -->|Bearer + real client IP| API
  P & S -.->|5-minute pre-signed URL| MN
  API --> PG
  API --> MN
  API -.->|INSTREAM| AV
  W --> PG
  API & W -->|PHI-free templates| N[(Mock outbox / SMTP / Twilio)]
  API -.->|rooms + tokens| D[(Daily.co or mock room)]
```

## A PHI request, step by step

```mermaid
sequenceDiagram
  participant B as Browser
  participant G as AuthGuard
  participant C as CapabilityGuard
  participant S as Service + AccessService
  participant I as AuditInterceptor
  participant DB as Postgres
  B->>G: GET /patients/:id (Bearer)
  G->>DB: session row: revoked? idle > 15/30 min?
  G-->>B: 401 SESSION_IDLE (if idle)
  G->>C: user, role
  C->>C: matrix: role may use demographics.read?
  C->>DB: DENIED audit event (if not) → 403
  C->>S: handler
  S->>DB: care relationship / break-glass grant?
  S->>S: AuditContext.deny(...) → 403 NO_CARE_RELATIONSHIP
  S->>DB: read row, decrypt fields (AAD = model.field.rowId)
  S->>S: AuditContext.touch(patient, fields)
  S-->>I: data
  I->>DB: advisory lock → prev hash → insert hash-chained event(s)
  I-->>B: 200 data (500 and no data if the audit write fails)
```

## Modules (`src/`)

| Module | Responsibility |
|---|---|
| `config` | Zod-validated environment, provider auto-selection, dev-key detection |
| `crypto` | `KeyProvider` (local KEK / AWS KMS), `CryptoService` (AES-256-GCM, envelope keys, blind indexes), field registry, rotation script |
| `audit` | `AuditContext` (AsyncLocalStorage), `AuditService` (append with chain, verify, list, CSV, access history), interceptor, admin controller |
| `auth` | Sign-up/verify, login, TOTP MFA, lockout, sessions + idle timeout, refresh rotation, CSRF, invites, guards |
| `access` | Care relationship, break-glass, patient filters for lists |
| `patients` | Profile, blind-index search, chart, care team |
| `scheduling` | Availability engine (Luxon, clinic tz), booking with advisory locks + exclusion constraints, reschedule, cancel window, check-in/no-show/complete, walk-in, calendar, waitlist |
| `documents` | Upload (magic bytes, scan, SSE), listing, 5-minute URLs, sharing |
| `intake` | Versioned templates, submissions with signatures |
| `messaging` | Threads, messages, read receipts, attachments, notifications |
| `clinical` | Encounters (draft/sign/amend), visit summaries, recalls |
| `video` | `VideoProvider` (mock / Daily.co), join window, presence |
| `privacy` | Access history, ZIP export, deletion workflow |
| `admin` | Staff, services, hours, policies, analytics |
| `automations` | Worker jobs (idempotent through `reminder_log`) |
| `notify`, `storage`, `settings`, `dev`, `health` | Providers and plumbing |

## Data model highlights

- Spec §5 tables plus `sessions`, `refresh_tokens`, `data_keys`, `break_glass_grants`, `waitlist_entries`, `reminder_log`, `outbox_messages`, `deletion_requests`, `staff_invites`, `provider_services`.
- `appointments`: two exclusion constraints (`btree_gist`): per provider on `[starts_at, blocked_until)` (visit + buffer) and per patient on `[starts_at, ends_at)`, for BOOKED/CHECKED_IN rows.
- `encounters`: trigger rejects any UPDATE/DELETE of a SIGNED row; `amends_id` is unique, so each version can be amended once.
- `audit_events`: `bigserial` id, `prev_hash`/`hash`, append-only by grants and triggers.

## Decisions

See `DECISIONS.md` for the reasoning behind each choice.
