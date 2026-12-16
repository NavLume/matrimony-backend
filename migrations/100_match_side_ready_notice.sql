-- Match payment flow (16 December 2026): when one side of an open match request becomes ready while the other is
-- not, the other side's agent (every admin when it has none) is told once. This remembers that the notice went, so
-- a later payment of an after-match instalment or the five-minute round does not tell them again. Cleared when the
-- side's "take it later" is taken back (it may become ready again later).
--
-- Additive: one nullable column.

ALTER TABLE matrimony.match_request_sides ADD COLUMN ready_notified_at timestamptz;

GRANT UPDATE (ready_notified_at) ON matrimony.match_request_sides TO matrimony_runtime;
