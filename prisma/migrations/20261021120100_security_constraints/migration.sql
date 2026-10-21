-- Database-enforced guarantees that don't fit in schema.prisma.

-- 1. No double booking. A provider's calendar is blocked on [starts_at, blocked_until)
--    (the visit plus its buffer); a patient can't be in two visits at once.
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "appointments"
  ADD CONSTRAINT "appointments_provider_no_overlap"
  EXCLUDE USING gist ("provider_id" WITH =, tstzrange("starts_at", "blocked_until", '[)') WITH &&)
  WHERE ("status" IN ('BOOKED', 'CHECKED_IN'));

ALTER TABLE "appointments"
  ADD CONSTRAINT "appointments_patient_no_overlap"
  EXCLUDE USING gist ("patient_id" WITH =, tstzrange("starts_at", "ends_at", '[)') WITH &&)
  WHERE ("status" IN ('BOOKED', 'CHECKED_IN'));

ALTER TABLE "appointments"
  ADD CONSTRAINT "appointments_valid_range" CHECK ("starts_at" < "ends_at" AND "ends_at" <= "blocked_until");

-- 2. The audit log is append-only for every role. Grants already stop the app role
--    (prisma/grants.sql); these triggers also stop the schema owner.
CREATE FUNCTION audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only (% blocked)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "audit_events_no_update_delete"
  BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();

CREATE TRIGGER "audit_events_no_truncate"
  BEFORE TRUNCATE ON "audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only();

-- 3. A signed encounter is immutable. Amendments are new rows (amends_id).
CREATE FUNCTION encounters_signed_locked() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" = 'SIGNED' THEN
    RAISE EXCEPTION 'encounter % is signed and cannot be changed', OLD."id"
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "encounters_signed_locked"
  BEFORE UPDATE OR DELETE ON "encounters"
  FOR EACH ROW EXECUTE FUNCTION encounters_signed_locked();

-- 4. Exactly one active data-encryption key (two processes booting on an empty DB can't both create one).
CREATE UNIQUE INDEX "data_keys_one_active" ON "data_keys" ("active") WHERE "active";
