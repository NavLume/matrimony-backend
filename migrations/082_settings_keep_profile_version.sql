-- Found in the browser test of 2 December 2026: a review became "out of date" the moment it was sent.
--
-- A waiting review is judged against the profile's version. The biodata wizard sends the profile for review and then
-- stores the member's "show on the website" answer, which lives on the profile row, so the version went up and no
-- agent could approve the request. Like a change of agent (migration 006), a change to a setting about the profile
-- says nothing new about the person, so it must not raise the version: the website answer, photo privacy, the
-- Verified mark and the matching override.
--
-- Every other update still raises it, including an update that writes the same values (the application uses that to
-- signal a change to the contact details or the partner preferences, stored in other tables). The settings above are
-- therefore only written when they actually change (see the repositories).
CREATE OR REPLACE FUNCTION matrimony.bump_profile_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    settings CONSTANT text[] := ARRAY[
        'assigned_agent_id', 'website_hidden', 'photo_privacy',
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

-- Requests already stuck by this: a first submission locks the profile, so what the agent reads is still exactly what
-- was sent, and only a setting can have raised the version. Point the waiting request at the current version. A waiting
-- change to a published profile is left alone (its member can cancel it and send it again).
-- Row security is forced on these tables, and a migration has no agency of its own, so it is lifted for the owner
-- inside this transaction and put back straight after.
ALTER TABLE matrimony.profile_reviews NO FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.member_profiles NO FORCE ROW LEVEL SECURITY;

UPDATE matrimony.profile_reviews r
   SET base_profile_version = p.version
  FROM matrimony.member_profiles p
 WHERE p.agency_id = r.agency_id AND p.id = r.profile_id
   AND r.status = 'pending' AND r.kind = 'initial_submission'
   AND p.status = 'pending_review' AND r.base_profile_version <> p.version;

ALTER TABLE matrimony.profile_reviews FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.member_profiles FORCE ROW LEVEL SECURITY;
