-- Extra identity documents (21 December 2026, owner decision).
--
-- A member still always sends their NID (the request itself, migration 033). With it, while the request
-- waits, they may add other documents: a passport, a birth certificate and a driving licence, each once,
-- so at most three. Staff of the client may add them too. Like the main document they are private, opened
-- only by staff who look after the client, and deleted from storage when the request is decided or
-- withdrawn. The runtime role may add a row and mark its file removed, nothing else.

CREATE TABLE matrimony.profile_verification_extras (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    verification_id uuid NOT NULL,
    doc_type text NOT NULL CHECK (doc_type IN ('passport', 'birth_certificate', 'driving_license')),
    file_key text NOT NULL,
    file_mime text NOT NULL CHECK (file_mime IN ('application/pdf', 'image/jpeg', 'image/png')),
    file_size integer NOT NULL CHECK (file_size BETWEEN 1 AND 5242880),
    submitted_by uuid NOT NULL,
    submitted_at timestamptz NOT NULL DEFAULT now(),
    file_removed_at timestamptz,
    -- One of each kind per request, so never more than three.
    PRIMARY KEY (agency_id, verification_id, doc_type),
    FOREIGN KEY (agency_id, verification_id) REFERENCES matrimony.profile_verifications(agency_id, id),
    FOREIGN KEY (agency_id, submitted_by) REFERENCES matrimony.accounts(agency_id, id)
);

ALTER TABLE matrimony.profile_verification_extras ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.profile_verification_extras FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.profile_verification_extras
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.profile_verification_extras TO matrimony_runtime;
GRANT UPDATE (file_removed_at) ON matrimony.profile_verification_extras TO matrimony_runtime;

-- An erasure also returns the extra documents' files for deletion and marks them removed.
ALTER FUNCTION matrimony.erase_profile_data(uuid, uuid) RENAME TO erase_profile_data_before_extras;
CREATE FUNCTION matrimony.erase_profile_data(p_agency uuid, p_profile uuid)
RETURNS TABLE (file_key text, file_kind text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = matrimony, pg_catalog AS $$
BEGIN
    IF p_agency IS DISTINCT FROM current_agency_id() THEN RAISE EXCEPTION 'wrong agency'; END IF;
    RETURN QUERY
        SELECT x.file_key, 'file'::text FROM profile_verification_extras x
            JOIN profile_verifications v ON (v.agency_id, v.id) = (x.agency_id, x.verification_id)
         WHERE v.agency_id = p_agency AND v.profile_id = p_profile AND x.file_removed_at IS NULL;
    UPDATE profile_verification_extras x SET file_removed_at = now()
      FROM profile_verifications v
     WHERE (v.agency_id, v.id) = (x.agency_id, x.verification_id) AND v.agency_id = p_agency
       AND v.profile_id = p_profile AND x.file_removed_at IS NULL;
    RETURN QUERY SELECT e.file_key, e.file_kind FROM erase_profile_data_before_extras(p_agency, p_profile) e;
END;
$$;
REVOKE ALL ON FUNCTION matrimony.erase_profile_data(uuid, uuid) FROM PUBLIC;
