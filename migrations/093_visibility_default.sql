-- Photo visibility is the adviser's decision (owner, 7 December 2026). Members are no longer asked, so "not asked"
-- (NULL) no longer means anything: every profile starts with answer 2, the default the owner chose. Released
-- candidates and connected families see the photo clearly; the public website card stays blurred as always. Staff may
-- change it per client to 1, 3 or 4.
--
-- Existing profiles without an answer get the one their two settings already describe (the live data is dummy data,
-- confirmed by the owner the same day, so nobody's earlier choice is lost).

ALTER TABLE matrimony.member_profiles NO FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.website_showcase NO FORCE ROW LEVEL SECURITY;

UPDATE matrimony.member_profiles
   SET website_hidden = website_hidden OR photo_privacy = 'blurred',
       visibility_choice = CASE
           WHEN photo_privacy = 'blurred' THEN 4
           WHEN website_hidden THEN 3
           ELSE 2
       END
 WHERE visibility_choice IS NULL;

DELETE FROM matrimony.website_showcase s
 USING matrimony.member_profiles m
 WHERE m.agency_id = s.agency_id AND m.id = s.profile_id AND m.website_hidden;

ALTER TABLE matrimony.member_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.website_showcase FORCE ROW LEVEL SECURITY;

-- New profiles: answer 2 agrees with the column defaults (website_hidden false, photo_privacy clear).
ALTER TABLE matrimony.member_profiles ALTER COLUMN visibility_choice SET DEFAULT 2;
