-- bKash and Nagad beside the bank account (owner, 29 December 2026). The client pays outside the platform and writes down
-- the number they paid from, the transaction ID and a screenshot; staff match it with the agency's own wallet.
ALTER TABLE matrimony.payment_receiving_accounts
    ADD COLUMN wallets jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(wallets) = 'object');
GRANT UPDATE (wallets) ON matrimony.payment_receiving_accounts TO matrimony_runtime;

ALTER TABLE matrimony.payment_claims
    DROP CONSTRAINT payment_claims_method_check,
    ADD CONSTRAINT payment_claims_method_check
        CHECK (method IN ('bank_transfer', 'bangla_qr', 'cash', 'bkash', 'nagad', 'other')),
    ADD COLUMN sender_number text CHECK (sender_number ~ '^01[3-9][0-9]{8}$'),
    ADD CONSTRAINT payment_claims_wallet_proof_check CHECK (
        status <> 'pending' OR method NOT IN ('bkash', 'nagad')
        OR (txn_ref IS NOT NULL AND sender_number IS NOT NULL));
GRANT UPDATE (sender_number) ON matrimony.payment_claims TO matrimony_runtime;

ALTER TABLE matrimony.client_payments
    DROP CONSTRAINT client_payments_method_check,
    ADD CONSTRAINT client_payments_method_check
        CHECK (method IN ('cash', 'bank', 'bkash', 'nagad', 'other', 'bangla_qr'));

-- One transaction ID confirms one payment. When a payment confirmed by mistake is reversed (not refunded), its ID is
-- released, so the same money can be confirmed again where it belongs.
ALTER TABLE matrimony.bank_credits ADD COLUMN released_at timestamptz;
GRANT UPDATE (released_at) ON matrimony.bank_credits TO matrimony_runtime;
DROP INDEX matrimony.bank_credits_reference;
CREATE UNIQUE INDEX bank_credits_reference ON matrimony.bank_credits
    (agency_id, lower(regexp_replace(bank_ref, '[[:space:]-]+', '', 'g')))
    WHERE bank_ref IS NOT NULL AND released_at IS NULL;

-- The number a client paid from goes when the client is erased, also from the payments that are kept.
CREATE FUNCTION matrimony.clear_claim_sender_on_erase() RETURNS trigger
LANGUAGE plpgsql SET search_path = matrimony, pg_catalog AS $$
BEGIN
    UPDATE payment_claims c SET sender_number = NULL
      FROM payment_requests r
     WHERE (r.agency_id, r.id) = (c.agency_id, c.request_id) AND r.agency_id = NEW.agency_id
       AND r.profile_id = NEW.id AND c.status <> 'pending' AND c.sender_number IS NOT NULL;
    RETURN NEW;
END;
$$;
CREATE TRIGGER member_profiles_clear_claim_sender
    AFTER UPDATE OF erased_at ON matrimony.member_profiles
    FOR EACH ROW WHEN (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL)
    EXECUTE FUNCTION matrimony.clear_claim_sender_on_erase();
