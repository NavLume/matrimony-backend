-- What people do after the free biodata download (owner and Shammo Bhai, 30 December 2026): look for a match, have the
-- biodata improved, or only the file. Also how many went on to send the registration form.
--
-- Only counts are kept, as for the downloads: per agency, Bangladesh day and choice. No person, address or cookie.

CREATE TABLE matrimony.biodata_choices (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    day date NOT NULL,
    choice text NOT NULL CHECK (choice IN ('find', 'improve', 'file_only', 'registered')),
    people integer NOT NULL DEFAULT 0 CHECK (people >= 0),
    PRIMARY KEY (agency_id, day, choice)
);

ALTER TABLE matrimony.biodata_choices ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.biodata_choices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.biodata_choices
    USING (agency_id = matrimony.current_agency_id()) WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.biodata_choices TO matrimony_runtime;
GRANT UPDATE (people) ON matrimony.biodata_choices TO matrimony_runtime;

-- A number left to have the biodata improved; 'biodata_maker' stays the one left to look for a match.
ALTER TABLE matrimony.website_leads DROP CONSTRAINT website_leads_asked_from_check;
ALTER TABLE matrimony.website_leads
    ADD CONSTRAINT website_leads_asked_from_check
    CHECK (asked_from IS NULL OR asked_from IN ('biodata_maker', 'biodata_help', 'match_link'));
