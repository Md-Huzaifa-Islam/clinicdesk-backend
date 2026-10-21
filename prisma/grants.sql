-- Applied after every `prisma migrate deploy` (docker-entrypoint.sh, test global setup),
-- so tables added by later migrations get the same privileges. Idempotent.
GRANT USAGE ON SCHEMA public TO clinicdesk_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO clinicdesk_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO clinicdesk_app;
-- Append-only audit log: read and insert, nothing else.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_events FROM clinicdesk_app;
-- The app role has no business with migration history or key material it didn't create.
REVOKE ALL ON _prisma_migrations FROM clinicdesk_app;
REVOKE UPDATE, DELETE ON data_keys FROM clinicdesk_app;
