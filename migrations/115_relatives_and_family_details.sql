-- The rest of a paper biodata (owner, 26 December 2026, from a real one at the agency's office). Every answer is optional.
--
--   member_profiles.relatives               grandparents, uncles, aunts and others, one entry each: relation, name, work,
--                                           deceased or not, or how many when they are not named one by one. Another
--                                           family reads them, names included, like the parents' names.
--   member_profiles.father_/mother_         the parents' education, and whether each is alive.
--   profile_contacts.present_address        full address of today: another family reads it only with the shared contact
--                                           details, once connected.
--   profile_contacts.birth_registration_no  for the agency only.
-- The table grants of migration 003 already cover the new columns.
ALTER TABLE matrimony.member_profiles
    ADD COLUMN relatives jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(relatives) = 'array' AND jsonb_array_length(relatives) <= 60),
    ADD COLUMN father_education text CHECK (father_education IS NULL OR char_length(father_education) <= 150),
    ADD COLUMN mother_education text CHECK (mother_education IS NULL OR char_length(mother_education) <= 150),
    ADD COLUMN father_life_status text CHECK (father_life_status IS NULL OR father_life_status IN ('living', 'deceased')),
    ADD COLUMN mother_life_status text CHECK (mother_life_status IS NULL OR mother_life_status IN ('living', 'deceased'));

ALTER TABLE matrimony.profile_contacts
    ADD COLUMN present_address text CHECK (present_address IS NULL OR char_length(present_address) <= 300),
    ADD COLUMN birth_registration_no text
        CHECK (birth_registration_no IS NULL OR char_length(birth_registration_no) <= 30);

-- The contact row is deleted on erasure (migration 052). The family answers go with the siblings of migration 114.
CREATE OR REPLACE FUNCTION matrimony.clear_occupation_detail_on_erase() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.erased_at IS NOT NULL THEN
    NEW.occupation_detail := NULL;
    NEW.siblings := '[]'::jsonb;
    NEW.relatives := '[]'::jsonb;
    NEW.father_education := NULL;
    NEW.mother_education := NULL;
    NEW.father_life_status := NULL;
    NEW.mother_life_status := NULL;
  END IF;
  RETURN NEW;
END;
$$;
