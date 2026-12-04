-- Where each confirmed payment goes is the agent's decision: any part of it to the fee before a match, any part to
-- the fee after one, now or later. A payment with no row here counts for the instalment it was asked for; a payment
-- the member sent on their own (stage `other`) waits, unassigned, until staff place it.
CREATE TABLE matrimony.payment_allocations (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    payment_id uuid NOT NULL,
    to_registration bigint NOT NULL CHECK (to_registration >= 0),
    to_success bigint NOT NULL CHECK (to_success >= 0),
    set_by uuid NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agency_id, payment_id),
    FOREIGN KEY (agency_id, payment_id) REFERENCES matrimony.client_payments(agency_id, id) ON DELETE CASCADE,
    FOREIGN KEY (agency_id, set_by) REFERENCES matrimony.accounts(agency_id, id)
);
ALTER TABLE matrimony.payment_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.payment_allocations
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
GRANT SELECT, INSERT ON matrimony.payment_allocations TO matrimony_runtime;
GRANT UPDATE (to_registration, to_success, set_by, updated_at) ON matrimony.payment_allocations TO matrimony_runtime;

-- A fee can now be changed after money was received, and the rest asked for again: only one request per stage may
-- be waiting at a time, while confirmed ones stay beside it.
DROP INDEX matrimony.payment_requests_one_active_stage;
CREATE UNIQUE INDEX payment_requests_one_active_stage ON matrimony.payment_requests (agency_id, profile_id, stage)
    WHERE status IN ('open', 'claimed') AND stage <> 'other';
