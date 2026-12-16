-- Match payment flow, step 2 (owner and Shammo Bhai, 16 December 2026; docs/features/match-payment-flow.md).
--
-- "Match" on an accepted proposal no longer records the match at once: it opens a match request with one side per
-- client. A side is ready when nothing before the match is unpaid, or when its agent chose to take the money later
-- (a date and a note) and an admin approved it (an admin choosing it is approved at once). The match is recorded when
-- both sides are ready; the request then points at the match.
--
-- Additive: two new tables. Readiness by payment is read from the instalments, never stored, so it cannot go stale.

CREATE TABLE matrimony.match_requests (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    interest_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'matched', 'cancelled')),
    started_by uuid NOT NULL,
    started_at timestamptz NOT NULL DEFAULT now(),
    note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
    -- The success story draft typed in the dialog (names, text, year, consentFrom), written when the match is recorded.
    story jsonb,
    match_id uuid,
    closed_by uuid,
    closed_at timestamptz,
    updated_at timestamptz,
    PRIMARY KEY (agency_id, id),
    FOREIGN KEY (agency_id, interest_id) REFERENCES matrimony.interests(agency_id, id),
    FOREIGN KEY (agency_id, started_by) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, closed_by) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, match_id) REFERENCES matrimony.couple_matches(agency_id, id),
    CHECK ((status = 'matched') = (match_id IS NOT NULL)),
    CHECK ((status = 'open') = (closed_at IS NULL))
);
-- One open request per proposal.
CREATE UNIQUE INDEX match_requests_one_open ON matrimony.match_requests (agency_id, interest_id)
    WHERE status = 'open';
CREATE INDEX match_requests_open ON matrimony.match_requests (agency_id, started_at) WHERE status = 'open';

CREATE TABLE matrimony.match_request_sides (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    request_id uuid NOT NULL,
    profile_id uuid NOT NULL,
    -- "Take it later": the date the client will pay by and a note for the admin.
    later_on date,
    later_note text CHECK (later_note IS NULL OR char_length(later_note) BETWEEN 1 AND 500),
    later_status text CHECK (later_status IN ('pending', 'approved', 'declined')),
    later_by uuid,
    later_at timestamptz,
    decided_by uuid,
    decided_at timestamptz,
    decline_reason text CHECK (decline_reason IS NULL OR char_length(decline_reason) BETWEEN 3 AND 300),
    PRIMARY KEY (agency_id, request_id, profile_id),
    FOREIGN KEY (agency_id, request_id) REFERENCES matrimony.match_requests(agency_id, id),
    FOREIGN KEY (agency_id, profile_id) REFERENCES matrimony.member_profiles(agency_id, id),
    FOREIGN KEY (agency_id, later_by) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, decided_by) REFERENCES matrimony.accounts(agency_id, id),
    -- The later columns go together; a decision exists only once decided; only a decline has a reason.
    CHECK ((later_status IS NULL) = (later_on IS NULL) AND (later_status IS NULL) = (later_note IS NULL)
           AND (later_status IS NULL) = (later_by IS NULL) AND (later_status IS NULL) = (later_at IS NULL)),
    CHECK ((later_status IN ('approved', 'declined')) = (decided_at IS NOT NULL)
           AND (decided_at IS NULL) = (decided_by IS NULL)),
    CHECK ((later_status = 'declined') = (decline_reason IS NOT NULL))
);
CREATE INDEX match_request_sides_pending ON matrimony.match_request_sides (agency_id, later_at)
    WHERE later_status = 'pending';

ALTER TABLE matrimony.match_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.match_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.match_requests
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
ALTER TABLE matrimony.match_request_sides ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.match_request_sides FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.match_request_sides
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.match_requests TO matrimony_runtime;
GRANT UPDATE (status, note, story, match_id, closed_by, closed_at, updated_at)
    ON matrimony.match_requests TO matrimony_runtime;
GRANT SELECT, INSERT ON matrimony.match_request_sides TO matrimony_runtime;
GRANT UPDATE (later_on, later_note, later_status, later_by, later_at, decided_by, decided_at, decline_reason)
    ON matrimony.match_request_sides TO matrimony_runtime;
