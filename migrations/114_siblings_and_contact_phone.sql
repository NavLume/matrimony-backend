-- Owner's own test of 25 December 2026.
--
--   member_profiles.siblings             one entry for each brother or sister: name, kind, work, married or not. The names
--                                        are for the agency; another family reads the rest only (the application leaves
--                                        the names out).
--   profile_contacts.contact_phone_e164  the number of the person to call (a parent, an uncle), beside the member's own.
-- The table grants of migration 003 already cover the new columns.
ALTER TABLE matrimony.member_profiles
    ADD COLUMN siblings jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(siblings) = 'array' AND jsonb_array_length(siblings) <= 20);

ALTER TABLE matrimony.profile_contacts
    ADD COLUMN contact_phone_e164 text
        CHECK (contact_phone_e164 IS NULL OR contact_phone_e164 ~ '^\+[1-9][0-9]{7,14}$');

-- The contact row is deleted on erasure (migration 052). The siblings go with the work detail of migration 080, whatever
-- function erased the profile.
CREATE OR REPLACE FUNCTION matrimony.clear_occupation_detail_on_erase() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.erased_at IS NOT NULL THEN
    NEW.occupation_detail := NULL;
    NEW.siblings := '[]'::jsonb;
  END IF;
  RETURN NEW;
END;
$$;
