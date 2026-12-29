-- A biodata may hold only the year of birth, or the year and month (owner, 29 December 2026): many paper biodatas say no more.
--
-- member_profiles.date_of_birth stays a whole date. When only a part is known it is the middle of that period (1 July, or
-- the 15th), so ages, filters and the fit keep working with a fair estimate; that day is never shown to anyone.
-- Rows written before this are whole dates. The table grants of migration 003 already cover the new column.
ALTER TABLE matrimony.member_profiles
    ADD COLUMN date_of_birth_precision text NOT NULL DEFAULT 'day'
        CHECK (date_of_birth_precision IN ('day', 'month', 'year')),
    ADD CONSTRAINT member_profiles_birth_period_check CHECK (
        date_of_birth IS NULL
        OR (date_of_birth_precision = 'year' AND extract(month FROM date_of_birth) = 7
            AND extract(day FROM date_of_birth) = 1)
        OR (date_of_birth_precision = 'month' AND extract(day FROM date_of_birth) = 15)
        OR date_of_birth_precision = 'day');

-- The function of migration 118 with the new column.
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
    NEW.date_of_birth_precision := 'day';
  END IF;
  RETURN NEW;
END;
$$;
