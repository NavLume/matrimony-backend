ALTER TABLE matrimony.payment_claims DROP CONSTRAINT payment_claims_submitted_role_check,
    ADD CHECK (submitted_role IN ('member', 'agent', 'admin')),
    ADD UNIQUE (agency_id, request_id, id);
GRANT UPDATE (status, decided_by, decided_at, decision_note, submitted_by, submitted_role)
    ON matrimony.payment_claims TO matrimony_runtime;

CREATE TABLE matrimony.bank_credits (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    source text NOT NULL CHECK (source = 'manual'),
    bank_ref text CHECK (char_length(bank_ref) BETWEEN 1 AND 60),
    credited_at date,
    amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 100000000),
    payment_id uuid,
    PRIMARY KEY (agency_id, id),
    UNIQUE (agency_id, payment_id),
    FOREIGN KEY (agency_id, payment_id) REFERENCES matrimony.client_payments(agency_id, id)
);
CREATE UNIQUE INDEX bank_credits_reference ON matrimony.bank_credits
    (agency_id, lower(regexp_replace(bank_ref, '[[:space:]-]+', '', 'g'))) WHERE bank_ref IS NOT NULL;

CREATE TABLE matrimony.payment_receipt_counters (
    agency_id uuid PRIMARY KEY REFERENCES matrimony.agencies(id),
    last_no bigint NOT NULL CHECK (last_no > 0)
);
ALTER TABLE matrimony.bank_credits ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.bank_credits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.bank_credits
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
ALTER TABLE matrimony.payment_receipt_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_receipt_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.payment_receipt_counters
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.bank_credits, matrimony.payment_receipt_counters TO matrimony_runtime;
GRANT UPDATE (payment_id) ON matrimony.bank_credits TO matrimony_runtime;
GRANT UPDATE (last_no) ON matrimony.payment_receipt_counters TO matrimony_runtime;

ALTER TABLE matrimony.client_payments
    DROP CONSTRAINT client_payments_method_check,
    ADD CHECK (method IN ('cash', 'bank', 'bkash', 'other', 'bangla_qr')),
    ADD COLUMN request_id uuid,
    ADD COLUMN claim_id uuid,
    ADD COLUMN bank_credit_id uuid,
    ADD COLUMN verification text CHECK (verification = 'manual'),
    ADD COLUMN verified_by uuid,
    ADD COLUMN receipt_no bigint CHECK (receipt_no > 0),
    ADD FOREIGN KEY (agency_id, request_id) REFERENCES matrimony.payment_requests(agency_id, id),
    ADD FOREIGN KEY (agency_id, request_id, claim_id) REFERENCES matrimony.payment_claims(agency_id, request_id, id),
    ADD FOREIGN KEY (agency_id, bank_credit_id) REFERENCES matrimony.bank_credits(agency_id, id),
    ADD FOREIGN KEY (agency_id, verified_by) REFERENCES matrimony.accounts(agency_id, id),
    ADD UNIQUE (agency_id, receipt_no),
    ADD UNIQUE (agency_id, claim_id),
    ADD UNIQUE (agency_id, bank_credit_id),
    ADD CHECK (
        (request_id IS NULL AND claim_id IS NULL AND bank_credit_id IS NULL AND verification IS NULL AND verified_by IS NULL AND receipt_no IS NULL)
        OR
        (request_id IS NOT NULL AND claim_id IS NOT NULL AND bank_credit_id IS NOT NULL AND verification IS NOT NULL AND verified_by IS NOT NULL AND receipt_no IS NOT NULL)
    );
CREATE UNIQUE INDEX client_payments_live_request ON matrimony.client_payments (agency_id, request_id)
    WHERE request_id IS NOT NULL AND voided_at IS NULL;
