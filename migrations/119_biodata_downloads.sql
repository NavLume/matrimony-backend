-- The free biodata maker on the public site (27 December 2026): how many biodatas were downloaded.
--
-- Only counts are kept: per agency, Bangladesh day, design and kind of file. Nothing the visitor wrote, no person,
-- address, cookie or device reaches the server.

CREATE TABLE matrimony.biodata_downloads (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    day date NOT NULL,
    design text NOT NULL CHECK (design IN ('gold', 'column', 'garden', 'plain')),
    kind text NOT NULL CHECK (kind IN ('pdf', 'picture')),
    downloads integer NOT NULL DEFAULT 0 CHECK (downloads >= 0),
    PRIMARY KEY (agency_id, day, design, kind)
);

ALTER TABLE matrimony.biodata_downloads ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.biodata_downloads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.biodata_downloads
    USING (agency_id = matrimony.current_agency_id()) WITH CHECK (agency_id = matrimony.current_agency_id());

GRANT SELECT, INSERT ON matrimony.biodata_downloads TO matrimony_runtime;
GRANT UPDATE (downloads) ON matrimony.biodata_downloads TO matrimony_runtime;
