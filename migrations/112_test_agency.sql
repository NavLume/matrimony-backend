-- The test agency (25 December 2026): the people and money made up before the launch stay in an agency of their own,
-- apart from the real one. The mark keeps its site out of search engines and its money out of the real totals.
-- Only the migration (owner) connection can set it: the runtime has no right to write this column.
ALTER TABLE matrimony.agencies ADD COLUMN is_test boolean NOT NULL DEFAULT false;
