-- A match link for many people (owner, 28 December 2026): one address for a group post or an email to a list.
--
-- Everybody who opens it gets an empty form. The first answers of a visitor make a row of their own under the link
-- (`parent_id`), with its own token kept in their browser; from there on it behaves like a link made for one person:
-- the same three people, three answers in all, joined to the enquiry it brings. A visit ends with its link.

ALTER TABLE matrimony.match_links
    ADD COLUMN shared boolean NOT NULL DEFAULT false,
    -- How often a link for many was opened without answers yet (a reload counts again).
    ADD COLUMN open_count integer NOT NULL DEFAULT 0 CHECK (open_count >= 0),
    ADD COLUMN parent_id uuid,
    ADD CONSTRAINT match_links_parent_fkey FOREIGN KEY (agency_id, parent_id)
        REFERENCES matrimony.match_links(agency_id, id) ON DELETE CASCADE,
    ADD CONSTRAINT match_links_shared_check
        CHECK (NOT shared OR (parent_id IS NULL AND answer_count = 0 AND lead_id IS NULL));
CREATE INDEX match_links_visits ON matrimony.match_links (agency_id, parent_id) WHERE parent_id IS NOT NULL;

GRANT UPDATE (open_count) ON matrimony.match_links TO matrimony_runtime;
