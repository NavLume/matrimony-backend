-- Phase 7 of the owner's member journey guide (7 December 2026): once a matched member has paid the after-match fee,
-- their journey is complete and they are asked, once, whether the agency may share their story. The answer is the
-- member's own, kept here per match and side. "Yes" also records that side's consent on the match's success story
-- (a draft is made when there is none yet); "No" takes that consent away and hides a published story. An admin still
-- decides what is published, and a story needs both sides' consent to be published (the existing check).

CREATE TABLE matrimony.story_answers (
    agency_id uuid NOT NULL,
    match_id uuid NOT NULL,
    profile_id uuid NOT NULL,
    answer boolean NOT NULL,
    answered_by uuid NOT NULL,
    answered_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agency_id, match_id, profile_id),
    FOREIGN KEY (agency_id, match_id) REFERENCES matrimony.couple_matches(agency_id, id),
    FOREIGN KEY (agency_id, profile_id) REFERENCES matrimony.member_profiles(agency_id, id) ON DELETE CASCADE,
    FOREIGN KEY (agency_id, answered_by) REFERENCES matrimony.accounts(agency_id, id)
);

ALTER TABLE matrimony.story_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.story_answers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.story_answers
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
GRANT SELECT, INSERT ON matrimony.story_answers TO matrimony_runtime;
GRANT UPDATE (answer, answered_by, answered_at) ON matrimony.story_answers TO matrimony_runtime;
