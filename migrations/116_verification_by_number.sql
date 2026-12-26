-- Identity by number (owner, 26 December 2026): staff may record a client's NID or birth certificate number when there
-- is no file to send. It is a request like any other: one waits at a time and someone else approves it. The number is
-- for the agency only, is kept after an approval, and goes when the request is turned down, taken back or the person
-- is erased.
ALTER TABLE matrimony.profile_verifications
    ALTER COLUMN file_key DROP NOT NULL,
    ALTER COLUMN file_mime DROP NOT NULL,
    ALTER COLUMN file_size DROP NOT NULL,
    ADD COLUMN document_number text CHECK (document_number IS NULL OR document_number ~ '^[0-9]{10,20}$'),
    ADD CHECK ((file_key IS NULL) = (file_mime IS NULL) AND (file_key IS NULL) = (file_size IS NULL)),
    ADD CHECK (document_number IS NULL OR doc_type IN ('nid', 'birth_certificate')),
    ADD CHECK (status <> 'pending' OR file_key IS NOT NULL OR document_number IS NOT NULL);

GRANT UPDATE (document_number) ON matrimony.profile_verifications TO matrimony_runtime;

CREATE FUNCTION matrimony.clear_document_number_on_erase() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE matrimony.profile_verifications SET document_number = NULL
   WHERE agency_id = NEW.agency_id AND profile_id = NEW.id AND document_number IS NOT NULL
     AND (status <> 'pending' OR file_key IS NOT NULL);
  -- A waiting request made of the number alone is taken back, so nothing is left to decide.
  UPDATE matrimony.profile_verifications
     SET document_number = NULL, status = 'withdrawn', decided_at = now()
   WHERE agency_id = NEW.agency_id AND profile_id = NEW.id AND document_number IS NOT NULL;
  RETURN NULL;
END;
$$;
CREATE TRIGGER member_profiles_clear_document_number AFTER UPDATE OF erased_at ON matrimony.member_profiles
    FOR EACH ROW WHEN (NEW.erased_at IS NOT NULL) EXECUTE FUNCTION matrimony.clear_document_number_on_erase();
