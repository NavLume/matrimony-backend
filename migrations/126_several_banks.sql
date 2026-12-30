-- Several bank accounts instead of one (owner, 30 December 2026). The client picks one of them, and the claim keeps
-- which one it was, so staff know where to look even after the account is changed or taken away.
-- `details` (the single account) is no longer read; it stays for the version that runs while this one is deployed.
ALTER TABLE matrimony.payment_receiving_accounts
    ADD COLUMN banks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(banks) = 'array');
UPDATE matrimony.payment_receiving_accounts
   SET banks = jsonb_build_array(details || jsonb_build_object('id', gen_random_uuid()))
 WHERE details IS NOT NULL;
GRANT UPDATE (banks) ON matrimony.payment_receiving_accounts TO matrimony_runtime;

ALTER TABLE matrimony.payment_claims
    ADD COLUMN paid_to jsonb CHECK (
        paid_to IS NULL OR (jsonb_typeof(paid_to) = 'object' AND method = 'bank_transfer'));
GRANT UPDATE (paid_to) ON matrimony.payment_claims TO matrimony_runtime;
