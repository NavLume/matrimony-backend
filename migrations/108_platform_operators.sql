-- The platform owners' own panel, above every agency (24 December 2026).
--
-- Its people are a separate identity: they are not accounts of an agency, no agency role can create or read them, and
-- the runtime role cannot add one (only scripts/platform-operator.ts, over the owner connection, can). The runtime sees
-- these tables only in a transaction that says it works for the platform (app.platform = 'on'), which one class sets.
--
-- Agency isolation is unchanged: the panel reads an agency inside that agency's own row-level security.
CREATE FUNCTION matrimony.is_platform() RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT coalesce(current_setting('app.platform', true), '') = 'on'
$$;
REVOKE ALL ON FUNCTION matrimony.is_platform() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION matrimony.is_platform() TO matrimony_runtime;

CREATE TABLE matrimony.platform_operators (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND email <> ''),
    display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    password_hash text NOT NULL,
    password_changed_at timestamptz NOT NULL DEFAULT now(),
    -- The authenticator secret, sealed with the server's key; null until the first sign-in sets it up.
    totp_secret text,
    -- The time step of the last code used, so one code never signs in twice.
    totp_last_step bigint NOT NULL DEFAULT 0,
    last_sign_in_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE matrimony.platform_audit (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The clock and not the transaction, so two lines of one transaction keep their order.
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    operator_id uuid NOT NULL REFERENCES matrimony.platform_operators(id),
    action text NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
    agency_id uuid REFERENCES matrimony.agencies(id),
    detail jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(detail) = 'object'),
    request_id text NOT NULL
);
CREATE INDEX platform_audit_recent ON matrimony.platform_audit (at DESC, id DESC);

ALTER TABLE matrimony.platform_operators ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.platform_operators FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON matrimony.platform_operators
    USING (matrimony.is_platform()) WITH CHECK (matrimony.is_platform());
ALTER TABLE matrimony.platform_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.platform_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON matrimony.platform_audit
    USING (matrimony.is_platform()) WITH CHECK (matrimony.is_platform());

GRANT SELECT ON matrimony.platform_operators TO matrimony_runtime;
GRANT UPDATE (password_hash, password_changed_at, totp_secret, totp_last_step, last_sign_in_at)
    ON matrimony.platform_operators TO matrimony_runtime;
-- Added to, never changed or removed.
GRANT SELECT, INSERT ON matrimony.platform_audit TO matrimony_runtime;

-- Turning an agency off or on, and its chat switch, belong to the platform. The runtime may write them only in a
-- platform transaction; an agency's own request (any role) is refused by the database itself.
GRANT UPDATE (status, chat_enabled) ON matrimony.agencies TO matrimony_runtime;
CREATE FUNCTION matrimony.guard_agency_platform_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.status IS DISTINCT FROM OLD.status OR NEW.chat_enabled IS DISTINCT FROM OLD.chat_enabled)
     AND NOT matrimony.is_platform()
     AND pg_has_role(session_user, 'matrimony_runtime', 'USAGE')
     AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = session_user AND rolsuper) THEN
    RAISE EXCEPTION 'only the platform can turn an agency or its features off or on'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION matrimony.guard_agency_platform_columns() FROM PUBLIC;
CREATE TRIGGER guard_platform_columns BEFORE UPDATE ON matrimony.agencies
    FOR EACH ROW EXECUTE FUNCTION matrimony.guard_agency_platform_columns();
