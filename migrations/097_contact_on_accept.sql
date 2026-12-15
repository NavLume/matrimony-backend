-- Accepting a proposal shares both sides' contact details at once (owner, 15 December 2026).
--
-- Until now each side had to press "share contact" separately after the proposal was accepted, so a client who had
-- paid still waited on the other family a second time. Now a yes from both sides is the agreement to exchange
-- contact details, except for a side who chose to talk through their adviser instead (asked when the request is
-- sent, and when it is answered). That side can still share later by hand.
--
-- sender_contact_via_adviser is NULL for requests made before this rule: their asker never agreed to automatic
-- sharing, so their contact is not shared on acceptance (they share by hand, as before).
-- Additive; existing accepted proposals are not changed.
ALTER TABLE matrimony.interests
  ADD COLUMN sender_contact_via_adviser boolean,
  ADD COLUMN recipient_contact_via_adviser boolean NOT NULL DEFAULT false;
GRANT UPDATE (sender_contact_via_adviser, recipient_contact_via_adviser) ON matrimony.interests TO matrimony_runtime;
