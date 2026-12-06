-- WP10: the trial before activation (owner decisions, 6 December 2026). Behind the agency setting trial.enabled,
-- which is off by default. A verified member who has not paid yet sees three real profiles (photo, age and
-- education only). The system picks the three at once from the member's preferences; the adviser may swap any of
-- them at any time. Every trial view is recorded (who saw whom, which day, clear or blurred photo).

CREATE TABLE matrimony.trial_picks (
    agency_id uuid NOT NULL,
    client_profile_id uuid NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 3),
    candidate_profile_id uuid NOT NULL,
    -- Null: the system picked it.
    picked_by uuid,
    picked_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agency_id, client_profile_id, slot),
    UNIQUE (agency_id, client_profile_id, candidate_profile_id),
    CHECK (client_profile_id <> candidate_profile_id),
    FOREIGN KEY (agency_id, client_profile_id) REFERENCES matrimony.member_profiles(agency_id, id) ON DELETE CASCADE,
    FOREIGN KEY (agency_id, candidate_profile_id) REFERENCES matrimony.member_profiles(agency_id, id) ON DELETE CASCADE,
    FOREIGN KEY (agency_id, picked_by) REFERENCES matrimony.accounts(agency_id, id)
);
CREATE INDEX trial_picks_by_candidate ON matrimony.trial_picks (agency_id, candidate_profile_id);

ALTER TABLE matrimony.trial_picks ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.trial_picks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.trial_picks
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
GRANT SELECT, INSERT ON matrimony.trial_picks TO matrimony_runtime;
GRANT UPDATE (candidate_profile_id, picked_by, picked_at) ON matrimony.trial_picks TO matrimony_runtime;

-- One row per viewer, viewed profile and Bangladesh day; a repeat view the same day counts up `times`.
CREATE TABLE matrimony.trial_views (
    agency_id uuid NOT NULL,
    viewer_profile_id uuid NOT NULL,
    viewed_profile_id uuid NOT NULL,
    view_date date NOT NULL,
    photo text NOT NULL CHECK (photo IN ('clear', 'blurred', 'none')),
    times integer NOT NULL DEFAULT 1 CHECK (times > 0),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agency_id, viewer_profile_id, viewed_profile_id, view_date),
    FOREIGN KEY (agency_id, viewer_profile_id) REFERENCES matrimony.member_profiles(agency_id, id) ON DELETE CASCADE,
    FOREIGN KEY (agency_id, viewed_profile_id) REFERENCES matrimony.member_profiles(agency_id, id) ON DELETE CASCADE
);
CREATE INDEX trial_views_by_viewed ON matrimony.trial_views (agency_id, viewed_profile_id, view_date);

ALTER TABLE matrimony.trial_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.trial_views FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.trial_views
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
GRANT SELECT, INSERT ON matrimony.trial_views TO matrimony_runtime;
GRANT UPDATE (photo, times, last_seen_at) ON matrimony.trial_views TO matrimony_runtime;
