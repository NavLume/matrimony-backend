-- What an agency has paid the platform of its share (24 December 2026, the owner's decision). The panel sets it against
-- the share that has fallen due and shows what is left.
--
-- Written by hand by the platform's own people. A line is never changed or removed: a mistake is cancelled with a reason
-- and written again. Like the panel's other tables, only a platform transaction sees it; an agency never does.
CREATE TABLE matrimony.platform_settlements (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 100000000),
    paid_on date NOT NULL,
    method text NOT NULL CHECK (method IN ('bank', 'bkash', 'cash', 'other')),
    reference text CHECK (char_length(reference) BETWEEN 1 AND 60),
    note text CHECK (char_length(note) BETWEEN 1 AND 300),
    recorded_by uuid NOT NULL REFERENCES matrimony.platform_operators(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    cancelled_at timestamptz,
    cancelled_by uuid REFERENCES matrimony.platform_operators(id),
    cancel_reason text CHECK (char_length(cancel_reason) BETWEEN 5 AND 300),
    CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL))
);
CREATE INDEX platform_settlements_by_agency ON matrimony.platform_settlements (agency_id, paid_on DESC);

ALTER TABLE matrimony.platform_settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.platform_settlements FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON matrimony.platform_settlements
    USING (matrimony.is_platform()) WITH CHECK (matrimony.is_platform());
GRANT SELECT, INSERT ON matrimony.platform_settlements TO matrimony_runtime;
GRANT UPDATE (cancelled_at, cancelled_by, cancel_reason) ON matrimony.platform_settlements TO matrimony_runtime;
