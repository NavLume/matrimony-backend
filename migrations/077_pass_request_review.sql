-- A member's "no, thank you" waits for their agent (owner decision, 30 November 2026).
--
-- Until now a member's pass took effect at once (migration 075). The agency wants the adviser in the loop: the member's
-- answer is recorded as a request on the released row, the agent who looks after the client (or an admin) approves it,
-- and only then the row moves to 'passed'. Declining the request leaves the profile in the window. Staff recording a
-- "no" for the client by phone stay direct. A request lives only on a released row; every move away from 'released'
-- clears it (removal, the pass itself, a connection between the two).
ALTER TABLE matrimony.client_candidates
    ADD COLUMN pass_requested_at timestamptz,
    ADD COLUMN pass_request_reason text
        CHECK (pass_request_reason IS NULL OR pass_request_reason ~ '^[a-z_]{2,30}$'),
    ADD CONSTRAINT client_candidates_pass_request_only_released
        CHECK (pass_requested_at IS NULL OR state = 'released'),
    ADD CONSTRAINT client_candidates_pass_request_reason_needs_request
        CHECK (pass_request_reason IS NULL OR pass_requested_at IS NOT NULL);

GRANT UPDATE (pass_requested_at, pass_request_reason) ON matrimony.client_candidates TO matrimony_runtime;

-- The agent's list of answers waiting for them.
CREATE INDEX client_candidates_pass_requested
    ON matrimony.client_candidates (agency_id, pass_requested_at)
    WHERE pass_requested_at IS NOT NULL;
