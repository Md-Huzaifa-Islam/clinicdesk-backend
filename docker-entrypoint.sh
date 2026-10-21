#!/bin/sh
set -e
# Migrations and grants run as the schema owner; the API itself connects as clinicdesk_app.
if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
  echo "Applying database migrations..."
  DATABASE_URL="$DATABASE_MIGRATION_URL" ./node_modules/.bin/prisma migrate deploy
  DATABASE_URL="$DATABASE_MIGRATION_URL" ./node_modules/.bin/prisma db execute --file prisma/grants.sql --schema prisma/schema.prisma
fi
exec "$@"
