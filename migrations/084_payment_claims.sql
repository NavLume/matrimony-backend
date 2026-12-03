CREATE TABLE matrimony.payment_claims (
    agency_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL,
    method text CHECK (method IN ('bank_transfer', 'bangla_qr')),
    claimed_amount bigint CHECK (claimed_amount BETWEEN 1 AND 100000000),
    paid_on date,
    txn_ref text CHECK (length(txn_ref) BETWEEN 1 AND 60),
    receipt_key text,
    receipt_mime text CHECK (receipt_mime IN ('application/pdf', 'image/jpeg', 'image/png')),
    receipt_size integer CHECK (receipt_size BETWEEN 1 AND 5242880),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'not_found', 'erased')),
    submitted_by uuid,
    submitted_role text CHECK (submitted_role = 'member'),
    submitted_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    submission_id uuid,
    decided_by uuid,
    decided_at timestamptz,
    decision_note text,
    PRIMARY KEY (agency_id, id),
    FOREIGN KEY (agency_id, request_id) REFERENCES matrimony.payment_requests(agency_id, id),
    FOREIGN KEY (agency_id, submitted_by) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, decided_by) REFERENCES matrimony.accounts(agency_id, id),
    UNIQUE (agency_id, receipt_key),
    CHECK (status <> 'pending' OR (
        receipt_key IS NOT NULL AND receipt_mime IS NOT NULL AND receipt_size IS NOT NULL
        AND method IS NOT NULL AND claimed_amount IS NOT NULL AND paid_on IS NOT NULL
        AND submitted_by IS NOT NULL AND submitted_role IS NOT NULL AND submission_id IS NOT NULL
    )),
    CHECK ((receipt_key IS NULL) = (receipt_mime IS NULL) AND (receipt_key IS NULL) = (receipt_size IS NULL))
);
CREATE UNIQUE INDEX payment_claims_one_pending
    ON matrimony.payment_claims (agency_id, request_id) WHERE status = 'pending';
CREATE INDEX payment_claims_by_request ON matrimony.payment_claims (agency_id, request_id);

ALTER TABLE matrimony.payment_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.payment_claims
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
GRANT SELECT, INSERT ON matrimony.payment_claims TO matrimony_runtime;
GRANT UPDATE (method, claimed_amount, paid_on, txn_ref, receipt_key, receipt_mime, receipt_size,
    updated_at, submission_id) ON matrimony.payment_claims TO matrimony_runtime;

-- Both erasure jobs collect file keys within their transaction and delete the objects after commit.
ALTER FUNCTION matrimony.erase_profile_data(uuid, uuid) RENAME TO erase_profile_data_before_claims;
CREATE FUNCTION matrimony.erase_profile_data(p_agency uuid, p_profile uuid)
RETURNS TABLE (file_key text, file_kind text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = matrimony, pg_catalog AS $$
BEGIN
    IF p_agency IS DISTINCT FROM current_agency_id() THEN RAISE EXCEPTION 'wrong agency'; END IF;
    -- Use the same lock as submission and fee-plan updates, before collecting any keys.
    PERFORM FROM member_profiles WHERE agency_id = p_agency AND id = p_profile FOR UPDATE;
    RETURN QUERY
        SELECT c.receipt_key, 'file'::text FROM payment_claims c
            JOIN payment_requests r ON (r.agency_id, r.id) = (c.agency_id, c.request_id)
         WHERE r.agency_id = p_agency AND r.profile_id = p_profile
           AND c.status IN ('pending', 'rejected', 'not_found') AND c.receipt_key IS NOT NULL;
    UPDATE payment_claims c SET status = 'erased', method = NULL, claimed_amount = NULL, paid_on = NULL,
        txn_ref = NULL, receipt_key = NULL, receipt_mime = NULL, receipt_size = NULL, submission_id = NULL,
        submitted_by = NULL, submitted_role = NULL, decided_by = NULL, decided_at = NULL, decision_note = NULL,
        updated_at = now()
      FROM payment_requests r
     WHERE (r.agency_id, r.id) = (c.agency_id, c.request_id) AND r.agency_id = p_agency
       AND r.profile_id = p_profile AND c.status IN ('pending', 'rejected', 'not_found');
    RETURN QUERY SELECT e.file_key, e.file_kind FROM erase_profile_data_before_claims(p_agency, p_profile) e;
END;
$$;
REVOKE ALL ON FUNCTION matrimony.erase_profile_data(uuid, uuid) FROM PUBLIC;

-- Extend the existing cancellation and audit trigger to claimed requests. Confirmed files are retained.
CREATE OR REPLACE FUNCTION matrimony.cancel_open_payment_requests_on_erase() RETURNS trigger
LANGUAGE plpgsql SET search_path = matrimony, pg_catalog AS $$
BEGIN
    WITH cancelled AS (
        UPDATE payment_requests SET status = 'cancelled', cancel_reason = 'profile_erased'
         WHERE agency_id = NEW.agency_id AND profile_id = NEW.id AND status IN ('open', 'claimed')
         RETURNING id
    ), events AS (
        SELECT id AS subject_id, gen_random_uuid() AS event_id FROM cancelled
    )
    INSERT INTO event_outbox (agency_id, id, event)
    SELECT NEW.agency_id, event_id, jsonb_build_object(
        'id', event_id, 'agencyId', NEW.agency_id, 'actorId', NULL,
        'type', 'payment.request_cancelled', 'subjectId', subject_id, 'version', 1,
        'occurredAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'correlationId', event_id::text
    ) FROM events;
    RETURN NEW;
END;
$$;
