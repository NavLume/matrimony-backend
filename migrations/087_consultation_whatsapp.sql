ALTER TABLE matrimony.website_leads
  ADD COLUMN whatsapp_confirmed_at timestamptz,
  ADD COLUMN whatsapp_confirmed_by uuid,
  ADD CONSTRAINT website_leads_whatsapp_confirmation_pair
    CHECK ((whatsapp_confirmed_at IS NULL) = (whatsapp_confirmed_by IS NULL)),
  ADD CONSTRAINT website_leads_whatsapp_confirmer
    FOREIGN KEY (agency_id, whatsapp_confirmed_by) REFERENCES matrimony.accounts (agency_id, id);

GRANT UPDATE (whatsapp_confirmed_at, whatsapp_confirmed_by)
  ON matrimony.website_leads TO matrimony_runtime;

CREATE TABLE matrimony.consultation_repeat_notices (
  agency_id uuid NOT NULL REFERENCES matrimony.agencies (id) ON DELETE CASCADE,
  identity_key text NOT NULL,
  notified_at timestamptz NOT NULL,
  PRIMARY KEY (agency_id, identity_key)
);

ALTER TABLE matrimony.consultation_repeat_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.consultation_repeat_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.consultation_repeat_notices
  USING (agency_id = matrimony.current_agency_id())
  WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.consultation_repeat_notices TO matrimony_runtime;
GRANT UPDATE (notified_at) ON matrimony.consultation_repeat_notices TO matrimony_runtime;
