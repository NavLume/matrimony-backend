-- Payment flow, step 4: cash taken in the office is recorded and confirmed in one action by the client's agent
-- or an admin, so a claim may have the method `cash` and a credit may have the source `cash`. Neither has a
-- receipt file.
ALTER TABLE matrimony.payment_claims DROP CONSTRAINT IF EXISTS payment_claims_method_check;
ALTER TABLE matrimony.payment_claims
    ADD CONSTRAINT payment_claims_method_check CHECK (method IN ('bank_transfer', 'bangla_qr', 'cash'));
ALTER TABLE matrimony.bank_credits DROP CONSTRAINT IF EXISTS bank_credits_source_check;
ALTER TABLE matrimony.bank_credits
    ADD CONSTRAINT bank_credits_source_check CHECK (source IN ('manual', 'cash'));
