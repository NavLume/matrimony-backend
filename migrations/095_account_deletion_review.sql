-- A member's own account deletion now waits for the agency (owner decision, 12 December 2026). The member asks with
-- their password and keeps using the account as before while the request waits. The member's agent (or any admin)
-- approves it, which starts the existing 14-day deletion (request_member_deletion: profile hidden, sessions ended,
-- erased after 14 days unless the member signs in again), or declines it with a reason the member reads.
-- One waiting request per account. Rows are never deleted; an erasure keeps them (they hold no personal text).

CREATE TABLE matrimony.account_deletion_requests (
    agency_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'declined', 'cancelled')),
    requested_at timestamptz NOT NULL DEFAULT now(),
    decided_by uuid,
    decided_at timestamptz,
    decline_reason text CHECK (decline_reason IS NULL OR char_length(decline_reason) BETWEEN 5 AND 300),
    PRIMARY KEY (agency_id, id),
    FOREIGN KEY (agency_id, account_id) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, decided_by) REFERENCES matrimony.accounts(agency_id, id),
    -- Approved and declined carry who and when; a declined one its reason; waiting and cancelled carry neither.
    CONSTRAINT account_deletion_requests_decision CHECK (
        (status IN ('approved', 'declined')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL)
        AND (status = 'declined') = (decline_reason IS NOT NULL)
    )
);

CREATE UNIQUE INDEX account_deletion_requests_one_pending
    ON matrimony.account_deletion_requests (agency_id, account_id) WHERE status = 'pending';
CREATE INDEX account_deletion_requests_list
    ON matrimony.account_deletion_requests (agency_id, status, requested_at DESC);

ALTER TABLE matrimony.account_deletion_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.account_deletion_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.account_deletion_requests
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
GRANT SELECT, INSERT ON matrimony.account_deletion_requests TO matrimony_runtime;
GRANT UPDATE (status, decided_by, decided_at, decline_reason)
    ON matrimony.account_deletion_requests TO matrimony_runtime;
