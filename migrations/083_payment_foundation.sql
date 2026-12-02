CREATE TABLE matrimony.payment_requests (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    profile_id uuid NOT NULL,
    stage text NOT NULL CHECK (stage IN ('registration', 'success')),
    amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 100000000),
    reference_code text NOT NULL CHECK (reference_code ~ '^[A-Z]{2}-[2-9]{5}$'),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'confirmed', 'cancelled')),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    cancelled_by uuid,
    cancel_reason text,
    PRIMARY KEY (agency_id, id),
    UNIQUE (agency_id, reference_code),
    FOREIGN KEY (agency_id, profile_id) REFERENCES matrimony.member_profiles(agency_id, id),
    FOREIGN KEY (agency_id, created_by) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, cancelled_by) REFERENCES matrimony.accounts(agency_id, id),
    CHECK ((status = 'cancelled') = (cancel_reason IS NOT NULL)),
    CHECK (cancelled_by IS NULL OR status = 'cancelled')
);
CREATE UNIQUE INDEX payment_requests_one_active_stage ON matrimony.payment_requests (agency_id, profile_id, stage)
    WHERE status <> 'cancelled';
CREATE INDEX payment_requests_by_profile ON matrimony.payment_requests (agency_id, profile_id, created_at DESC);

CREATE TABLE matrimony.payment_receiving_accounts (
    agency_id uuid PRIMARY KEY REFERENCES matrimony.agencies(id),
    details jsonb CHECK (details IS NULL OR jsonb_typeof(details) = 'object'),
    qr_key text
);

ALTER TABLE matrimony.payment_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.payment_requests
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
ALTER TABLE matrimony.payment_receiving_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_receiving_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.payment_receiving_accounts
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.payment_requests TO matrimony_runtime;
GRANT UPDATE (amount, status, cancelled_by, cancel_reason) ON matrimony.payment_requests TO matrimony_runtime;
GRANT SELECT, INSERT ON matrimony.payment_receiving_accounts TO matrimony_runtime;
GRANT UPDATE (details, qr_key) ON matrimony.payment_receiving_accounts TO matrimony_runtime;

-- Both member-account deletion and assisted-client erasure mark the profile erased in erase_profile_data.
-- Keep the request and its reference, and record a system event for each open request cancelled.
CREATE FUNCTION matrimony.cancel_open_payment_requests_on_erase() RETURNS trigger
LANGUAGE plpgsql SET search_path = matrimony, pg_catalog AS $$
BEGIN
    WITH cancelled AS (
        UPDATE payment_requests SET status = 'cancelled', cancel_reason = 'profile_erased'
         WHERE agency_id = NEW.agency_id AND profile_id = NEW.id AND status = 'open'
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

CREATE TRIGGER member_profiles_cancel_open_payment_requests
    AFTER UPDATE OF erased_at ON matrimony.member_profiles
    FOR EACH ROW WHEN (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL)
    EXECUTE FUNCTION matrimony.cancel_open_payment_requests_on_erase();
