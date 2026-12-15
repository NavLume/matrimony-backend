-- Staff pick candidates by hand from every published profile (owner, 15 December 2026).
--
-- Until now an agent could only release what "Find candidates" proposed from the client's preferences. The agent
-- now also searches every published profile of the other gender and releases the ones they judged right themselves.
-- Such a row is marked, so the client page can say it was the agent's own choice, not the system's suggestion.
-- Additive: existing rows are not hand-picked.
ALTER TABLE matrimony.client_candidates ADD COLUMN hand_picked boolean NOT NULL DEFAULT false;
GRANT UPDATE (hand_picked) ON matrimony.client_candidates TO matrimony_runtime;
