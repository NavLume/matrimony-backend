-- Family status as a choice of several in the partner preferences (owner, 17 December 2026): a member may tick, for
-- example, "Middle class" and "Lower middle class" instead of giving one minimum. The new list replaces the single
-- minimum `family_status_min_code` (from migration 001), which the application no longer reads or writes; the old
-- column and its values are kept, so this change is additive and nothing is lost.
--
-- Existing minimums become the list of that status and every higher one, in the order of FAMILY_STATUSES in
-- src/bo/dictionaries.ts (lower, lower_middle, middle, upper_middle, upper), which is what the minimum meant.
-- The table grants of migration 003 already cover the new column.
ALTER TABLE matrimony.partner_preferences
    ADD COLUMN family_status_codes text[] NOT NULL DEFAULT '{}';

UPDATE matrimony.partner_preferences p
   SET family_status_codes = ARRAY(
         SELECT s.code
           FROM unnest(ARRAY['lower', 'lower_middle', 'middle', 'upper_middle', 'upper'])
                WITH ORDINALITY AS s(code, at)
          WHERE s.at >= (SELECT m.at
                           FROM unnest(ARRAY['lower', 'lower_middle', 'middle', 'upper_middle', 'upper'])
                                WITH ORDINALITY AS m(code, at)
                          WHERE m.code = p.family_status_min_code)
          ORDER BY s.at)
 WHERE p.family_status_min_code IN ('lower', 'lower_middle', 'middle', 'upper_middle', 'upper');
