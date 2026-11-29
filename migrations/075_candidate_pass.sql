-- A client can say "no, thank you" to a profile released to them (29 November 2026, spec gap G3).
--
-- Until now a released profile stayed in the client's window until staff removed it; the client could only say yes
-- or nothing. Now the client (or the staff who look after them, when the client asked by phone) passes on it: the
-- row moves from 'released' to 'passed', so it leaves the client's window and frees its place under the cap, and the
-- system never proposes it again. The other family is never told: no request was ever sent to them. The optional
-- reason uses the same pick-list as a declined proposal (kept in the application) and is private to the agency.
-- Staff can put a passed profile back into the window (state 'released' again) when the client changes their mind.
ALTER TABLE matrimony.client_candidates
    DROP CONSTRAINT client_candidates_state_check,
    ADD CONSTRAINT client_candidates_state_check
        CHECK (state IN ('proposed', 'lapsed', 'released', 'removed', 'passed')),
    ADD COLUMN pass_reason text CHECK (pass_reason IS NULL OR pass_reason ~ '^[a-z_]{2,30}$'),
    ADD COLUMN passed_by uuid,
    ADD COLUMN passed_at timestamptz,
    -- Whether the client pressed it themselves (false: staff recorded it for them).
    ADD COLUMN passed_by_client boolean,
    ADD CONSTRAINT client_candidates_pass_fields_together
        CHECK ((passed_by IS NULL) = (passed_at IS NULL) AND (passed_at IS NULL) = (passed_by_client IS NULL)),
    ADD CONSTRAINT client_candidates_pass_only_when_passed
        -- A passed profile that staff later remove for good keeps the client's answer on record.
        CHECK (state IN ('passed', 'removed') OR (passed_at IS NULL AND pass_reason IS NULL)),
    ADD CONSTRAINT client_candidates_passed_by_fk
        FOREIGN KEY (agency_id, passed_by) REFERENCES matrimony.accounts(agency_id, id);

GRANT UPDATE (pass_reason, passed_by, passed_at, passed_by_client)
    ON matrimony.client_candidates TO matrimony_runtime;
