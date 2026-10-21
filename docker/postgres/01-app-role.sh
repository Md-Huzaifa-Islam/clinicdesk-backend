#!/bin/sh
# Runs once on a fresh Postgres volume. Creates the restricted login role the API uses.
# It is NOT a superuser and owns no tables; prisma/grants.sql gives it table privileges,
# with only SELECT/INSERT on the append-only audit_events table.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_password="$APP_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE clinicdesk_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clinicdesk_app')
\gexec
SQL
