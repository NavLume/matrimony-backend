-- Staff write down a payment they received in one form, by cash, bank, bKash or another way, with or without a receipt
-- (owner, 26 December 2026). Its confirmed claim keeps how it was paid; client_payments already allows these.
ALTER TABLE matrimony.payment_claims DROP CONSTRAINT IF EXISTS payment_claims_method_check;
ALTER TABLE matrimony.payment_claims
    ADD CONSTRAINT payment_claims_method_check
    CHECK (method IN ('bank_transfer', 'bangla_qr', 'cash', 'bkash', 'other'));
