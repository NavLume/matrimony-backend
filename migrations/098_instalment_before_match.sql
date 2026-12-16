-- Match payment flow, step 1 (owner and Shammo Bhai, 16 December 2026). Each instalment says whether it is paid before
-- the match is recorded or after it. The first instalment is the fee before matching (the search starts when it is
-- paid), so it is always "before". Later instalments are "after" unless the agent ticks them; at the match the
-- agents see what is still owed before it, and the "after" ones are asked for once the match is recorded.
--
-- Additive: a new column with a default, existing first instalments set to "before".

ALTER TABLE matrimony.fee_instalments ADD COLUMN before_match boolean NOT NULL DEFAULT false;

ALTER TABLE matrimony.fee_instalments NO FORCE ROW LEVEL SECURITY;
UPDATE matrimony.fee_instalments SET before_match = true WHERE position = 1;
ALTER TABLE matrimony.fee_instalments FORCE ROW LEVEL SECURITY;

ALTER TABLE matrimony.fee_instalments
    ADD CONSTRAINT fee_instalments_first_before_match CHECK (position <> 1 OR before_match);

GRANT UPDATE (before_match) ON matrimony.fee_instalments TO matrimony_runtime;
