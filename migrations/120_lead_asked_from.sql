-- A number left after a free biodata download (owner, 27 December 2026).
--
-- Someone who made a biodata may leave a name and number on the same page. It is kept as an ordinary call request;
-- this only records where on the site it was asked, so staff know what the person was doing. Written once with the
-- enquiry, like the origin (no UPDATE grant). Additive: existing rows stay empty. Nothing of the biodata is kept.

ALTER TABLE matrimony.website_leads
    ADD COLUMN asked_from text CHECK (asked_from IS NULL OR asked_from IN ('biodata_maker'));
