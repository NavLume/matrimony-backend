-- Two owner requests from the browser test of 1 December 2026.
--
-- 1. "Other" kind of work needs a detail. When the type of work is "other", the member writes what exactly they do
--    (at most 80 characters). Kept only while the type of work is "other"; the application clears it otherwise.
--    The table grants of migration 003 already cover the new column.
ALTER TABLE matrimony.member_profiles
    ADD COLUMN occupation_detail text
        CHECK (occupation_detail IS NULL OR char_length(occupation_detail) BETWEEN 1 AND 80);

-- The erasure functions (migration 052) list the personal columns they clear. Rather than copy those long functions
-- again, a profile that is erased loses its free-text work detail here, whatever function erased it.
CREATE FUNCTION matrimony.clear_occupation_detail_on_erase() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.erased_at IS NOT NULL THEN
    NEW.occupation_detail := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER member_profiles_clear_occupation_detail BEFORE UPDATE ON matrimony.member_profiles
    FOR EACH ROW EXECUTE FUNCTION matrimony.clear_occupation_detail_on_erase();

-- 2. One mobile number registers only once. Self-registration looks the number up among the contact numbers of
--    profiles, so that lookup gets an index.
CREATE INDEX profile_contacts_phone ON matrimony.profile_contacts (agency_id, phone_e164)
    WHERE phone_e164 IS NOT NULL;
