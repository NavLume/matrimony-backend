-- Emails about inbox lines (25 December 2026, owner): with no text messages and no push, a member who does not sign in
-- never learned that a match, a proposal or a payment was waiting, nor an agent that an enquiry or a review was.
--
--   notifications.emailed_at   the line was taken for an email, so it is never sent twice
--   outbound_emails            one row for every such email sent or tried: who and which kinds, never the text or the
--                              address. The limits per person and per day count these rows.
CREATE TABLE matrimony.outbound_emails (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    account_id uuid NOT NULL,
    kinds text[] NOT NULL,
    status text NOT NULL CHECK (status IN ('sent', 'failed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agency_id, id),
    FOREIGN KEY (agency_id, account_id) REFERENCES matrimony.accounts(agency_id, id)
);
CREATE INDEX outbound_emails_recent ON matrimony.outbound_emails (agency_id, account_id, created_at DESC);
ALTER TABLE matrimony.outbound_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.outbound_emails FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.outbound_emails
    USING (agency_id = matrimony.current_agency_id()) WITH CHECK (agency_id = matrimony.current_agency_id());
GRANT SELECT, INSERT ON matrimony.outbound_emails TO matrimony_runtime;

ALTER TABLE matrimony.notifications ADD COLUMN emailed_at timestamptz;
-- Nothing that is in an inbox today is emailed afterwards.
UPDATE matrimony.notifications SET emailed_at = now() WHERE emailed_at IS NULL;
GRANT UPDATE (emailed_at) ON matrimony.notifications TO matrimony_runtime;
CREATE INDEX notifications_to_email ON matrimony.notifications (agency_id, created_at) WHERE emailed_at IS NULL;
