-- Every change of a client's total fee, for the platform owners' Checks page (24 December 2026).
--
-- `client_agreements` keeps only the fee as it is now, and the platform's share is reckoned from it, so a fee made
-- smaller left no trace. The database itself writes the line, whatever code changed the fee. Nothing before this
-- migration is known. It holds no name; the client is named by id only.
CREATE TABLE matrimony.client_fee_changes (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    profile_id uuid NOT NULL,
    old_amount bigint NOT NULL,
    new_amount bigint NOT NULL,
    changed_by uuid NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agency_id, id),
    CHECK (old_amount <> new_amount),
    FOREIGN KEY (agency_id, profile_id) REFERENCES matrimony.member_profiles(agency_id, id),
    FOREIGN KEY (agency_id, changed_by) REFERENCES matrimony.accounts(agency_id, id)
);
CREATE INDEX client_fee_changes_recent ON matrimony.client_fee_changes (agency_id, changed_at DESC);

ALTER TABLE matrimony.client_fee_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.client_fee_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.client_fee_changes
    USING (agency_id = matrimony.current_agency_id()) WITH CHECK (agency_id = matrimony.current_agency_id());
-- Read only: the runtime cannot write, change or remove a line, only the trigger below adds one.
GRANT SELECT ON matrimony.client_fee_changes TO matrimony_runtime;

CREATE FUNCTION matrimony.keep_fee_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = matrimony, public AS $$
BEGIN
  INSERT INTO client_fee_changes (agency_id, profile_id, old_amount, new_amount, changed_by)
  VALUES (NEW.agency_id, NEW.profile_id, OLD.amount, NEW.amount, NEW.set_by);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION matrimony.keep_fee_change() FROM PUBLIC;
CREATE TRIGGER keep_fee_change AFTER UPDATE ON matrimony.client_agreements
    FOR EACH ROW WHEN (NEW.stage = 'total' AND NEW.amount IS DISTINCT FROM OLD.amount)
    EXECUTE FUNCTION matrimony.keep_fee_change();
