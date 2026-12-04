-- A member may send a payment at any time, without waiting for the office to ask for it. It is a request of the
-- stage `other` that the member opens together with its receipt, so it goes through the same check, confirmation and
-- numbered receipt as a fee instalment. There is no fee agreement for this stage, and it never opens matching.
ALTER TABLE matrimony.payment_requests DROP CONSTRAINT IF EXISTS payment_requests_stage_check;
ALTER TABLE matrimony.payment_requests
    ADD CONSTRAINT payment_requests_stage_check CHECK (stage IN ('registration', 'success', 'other'));
ALTER TABLE matrimony.client_payments DROP CONSTRAINT IF EXISTS client_payments_stage_check;
ALTER TABLE matrimony.client_payments
    ADD CONSTRAINT client_payments_stage_check CHECK (stage IN ('registration', 'success', 'other'));

-- One active request per fee stage as before; a member may have several of their own payments.
DROP INDEX matrimony.payment_requests_one_active_stage;
CREATE UNIQUE INDEX payment_requests_one_active_stage ON matrimony.payment_requests (agency_id, profile_id, stage)
    WHERE status <> 'cancelled' AND stage <> 'other';
