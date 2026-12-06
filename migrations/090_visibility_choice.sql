-- Who may see a member before their adviser introduces them (6 December 2026, member dashboard WP8).
--
-- One question with four answers replaces two separate settings for the member: the website switch
-- (`website_hidden`) and photo privacy (`photo_privacy`). The two columns stay, because the showcase and the photo
-- rules read them; the answer sets them, so they can never say two different things.
--
--   1  a blurred card on the website, released families see the photo clearly, and later (the trial, WP10, not built
--      yet) members whose identity is verified may see the photo, age and education
--   2  a blurred card on the website, released families see the photo clearly
--   3  no card on the website, released families see the photo clearly
--   4  no card on the website, the photo stays blurred until a proposal is accepted (connected)
--   NULL  not asked yet: today's behaviour (card shown, photo clear) and never in a trial
--
-- The combination "card shown but photo blurred" is no longer offered: the most private choice wins, so a member who
-- had it gets 4 and their card leaves the website.
ALTER TABLE matrimony.member_profiles
    ADD COLUMN visibility_choice smallint CHECK (visibility_choice BETWEEN 1 AND 4);

-- The answer is a setting about the profile, like the two it sets (migration 082): changing it must not raise the
-- profile's version, or a waiting review would turn "out of date".
CREATE OR REPLACE FUNCTION matrimony.bump_profile_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    settings CONSTANT text[] := ARRAY[
        'assigned_agent_id', 'website_hidden', 'photo_privacy', 'visibility_choice',
        'verified_at', 'verified_by', 'verified_checks',
        'matching_override_at', 'matching_override_by', 'matching_override_reason'
    ];
    ignored CONSTANT text[] := settings || ARRAY['version', 'updated_at'];
BEGIN
    IF (to_jsonb(NEW) - ignored) = (to_jsonb(OLD) - ignored)
       AND (to_jsonb(NEW) - ARRAY['version', 'updated_at'])
        <> (to_jsonb(OLD) - ARRAY['version', 'updated_at']) THEN
        NEW.version := OLD.version;
    ELSE
        NEW.version := OLD.version + 1;
    END IF;
    RETURN NEW;
END;
$$;

-- Row security is forced on these tables and a migration has no agency of its own, so it is lifted for the owner
-- inside this transaction and put back straight after (as in migration 082).
ALTER TABLE matrimony.member_profiles NO FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.website_showcase NO FORCE ROW LEVEL SECURITY;

-- A member who already chose something keeps it. Untouched drafts stay NULL, so the question is asked in the steps.
UPDATE matrimony.member_profiles
   SET website_hidden = website_hidden OR photo_privacy = 'blurred',
       visibility_choice = CASE
           WHEN photo_privacy = 'blurred' THEN 4
           WHEN website_hidden THEN 3
           ELSE 2
       END
 WHERE status <> 'draft' OR website_hidden OR photo_privacy = 'blurred';

-- A card that is now hidden leaves the agency's showcase too, as switching it off always did.
DELETE FROM matrimony.website_showcase s
 USING matrimony.member_profiles m
 WHERE m.agency_id = s.agency_id AND m.id = s.profile_id AND m.website_hidden;

ALTER TABLE matrimony.member_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.website_showcase FORCE ROW LEVEL SECURITY;

-- Once answered, the three columns agree.
ALTER TABLE matrimony.member_profiles
    ADD CONSTRAINT member_profiles_visibility_consistent CHECK (
        visibility_choice IS NULL
        OR (visibility_choice IN (1, 2) AND NOT website_hidden AND photo_privacy = 'clear')
        OR (visibility_choice = 3 AND website_hidden AND photo_privacy = 'clear')
        OR (visibility_choice = 4 AND website_hidden AND photo_privacy = 'blurred')
    );

GRANT UPDATE (visibility_choice) ON matrimony.member_profiles TO matrimony_runtime;
