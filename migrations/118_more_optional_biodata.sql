-- What families write on their own paper biodata and the form did not ask (owner, 26 December 2026, from the biodatas the
-- agency received). Every answer is optional.
--
--   member_profiles.education_history   each exam or degree: name, institution, subject, year, result.
--   member_profiles.past_jobs           earlier work: post, employer, years.
--   member_profiles.birth_place         where the person was born or grew up.
--   member_profiles.languages           the languages they speak.
--   member_profiles.home_info           own house, flat or land, in the family's own words.
--   partner_preferences.partner_note    who they are looking for, in their own words. Never used for scoring.
--                                       Another family reads all of the above with the rest of the biodata.
--   member_profiles.nickname, health_info, profile_contacts.whatsapp_e164   for the agency only.
-- The table grants of migration 003 already cover the new columns.
ALTER TABLE matrimony.member_profiles
    ADD COLUMN education_history jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(education_history) = 'array' AND jsonb_array_length(education_history) <= 10),
    ADD COLUMN past_jobs jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(past_jobs) = 'array' AND jsonb_array_length(past_jobs) <= 10),
    ADD COLUMN nickname text CHECK (nickname IS NULL OR char_length(nickname) <= 60),
    ADD COLUMN birth_place text CHECK (birth_place IS NULL OR char_length(birth_place) <= 150),
    ADD COLUMN languages text CHECK (languages IS NULL OR char_length(languages) <= 150),
    ADD COLUMN health_info text CHECK (health_info IS NULL OR char_length(health_info) <= 500),
    ADD COLUMN home_info text CHECK (home_info IS NULL OR char_length(home_info) <= 300);

ALTER TABLE matrimony.profile_contacts
    ADD COLUMN whatsapp_e164 text
        CHECK (whatsapp_e164 IS NULL OR whatsapp_e164 ~ '^\+[1-9][0-9]{7,14}$');

ALTER TABLE matrimony.partner_preferences
    ADD COLUMN partner_note text CHECK (partner_note IS NULL OR char_length(partner_note) <= 1000);

-- The contact and preference rows are deleted on erasure (migration 052); the profile's own answers go here.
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
    NEW.education_history := '[]'::jsonb;
    NEW.past_jobs := '[]'::jsonb;
    NEW.nickname := NULL;
    NEW.birth_place := NULL;
    NEW.languages := NULL;
    NEW.health_info := NULL;
    NEW.home_info := NULL;
  END IF;
  RETURN NEW;
END;
$$;
