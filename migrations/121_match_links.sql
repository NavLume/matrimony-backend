-- Match links (owner, 28 December 2026): a private page a member of staff sends to one person who is looking.
--
-- The person gives a few facts and at once sees up to three clients who fit, without a name and with a blurred
-- photo. Each link is made by staff for one person, stops after a few days and answers only a few times, so nobody
-- can walk through the clients with it. The three people shown are kept, so the same link always shows the same three.
-- `answers` holds what the visitor picked, never their name (it stays in their browser until they leave a number).
-- An enquiry or a registration that comes through the link is joined to it by `lead_id`.

CREATE TABLE matrimony.match_links (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    -- The secret part of the address: small letters and digits with no look-alikes.
    token text NOT NULL CHECK (token ~ '^[a-z0-9]{12}$'),
    -- What staff wrote to know whom it is for. Never shown to the visitor.
    label text NOT NULL CHECK (char_length(label) BETWEEN 2 AND 80),
    locale text NOT NULL DEFAULT 'bn' CHECK (locale IN ('bn', 'en')),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    closed_at timestamptz,
    -- First opened in a browser (a messenger's own link preview does not count).
    opened_at timestamptz,
    answered_at timestamptz,
    answer_count smallint NOT NULL DEFAULT 0 CHECK (answer_count BETWEEN 0 AND 3),
    answers jsonb,
    shown uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(shown) <= 3),
    lead_id uuid,
    PRIMARY KEY (agency_id, id),
    UNIQUE (token),
    FOREIGN KEY (agency_id, created_by) REFERENCES matrimony.accounts(agency_id, id),
    CHECK ((answer_count = 0) = (answers IS NULL))
);
CREATE INDEX match_links_recent ON matrimony.match_links (agency_id, created_at DESC);

ALTER TABLE matrimony.match_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.match_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.match_links
    USING (agency_id = matrimony.current_agency_id()) WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT, DELETE ON matrimony.match_links TO matrimony_runtime;
GRANT UPDATE (closed_at, opened_at, answered_at, answer_count, answers, shown, lead_id)
    ON matrimony.match_links TO matrimony_runtime;

-- A number left on such a page is an ordinary call request that says where it was asked.
ALTER TABLE matrimony.website_leads DROP CONSTRAINT website_leads_asked_from_check;
ALTER TABLE matrimony.website_leads
    ADD CONSTRAINT website_leads_asked_from_check
    CHECK (asked_from IS NULL OR asked_from IN ('biodata_maker', 'match_link'));
