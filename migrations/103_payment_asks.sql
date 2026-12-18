-- "Ask as you go" (owner, 18 December 2026; docs/features/payment-asks.md). Staff no longer plan every instalment up
-- front and open each one later: they save a total fee on its own and ask for one payment at a time, and an ask is
-- open for the client from the moment it is made. An ask is still a `fee_instalments` row with its payment window
-- (`payment_requests` row) opened in the same transaction, so receipts, claims, the agenda and the match request
-- keep reading the same tables.
--
-- Additive and safe on existing rows (all live clients are demo data):
--   1. Before or after the match is now decided by when the ask is made, so a client matched with nothing asked can
--      have a first ask "after the match": the check that position 1 is always before is dropped.
--   2. Parts of an older plan that were never opened (no live payment window) are not asks: they are marked removed
--      (`removed_at`), never deleted, and the remaining asks are numbered 1, 2, 3 again in their old order.
--   3. Cancelling the first ask takes its derived agreements (`registration`, `success`) away, so the runtime may now
--      delete a `client_agreements` row (RLS still keeps it to its own agency).

ALTER TABLE matrimony.fee_instalments DROP CONSTRAINT IF EXISTS fee_instalments_first_before_match;

-- The owner reads every agency's rows here, as in 094.
ALTER TABLE matrimony.fee_instalments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_requests NO FORCE ROW LEVEL SECURITY;

UPDATE matrimony.fee_instalments i
   SET removed_at = now(), updated_at = now()
 WHERE i.removed_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM matrimony.payment_requests q
                    WHERE q.agency_id = i.agency_id AND q.instalment_id = i.id AND q.status <> 'cancelled');

WITH numbered AS (
    SELECT agency_id, id,
           row_number() OVER (PARTITION BY agency_id, profile_id ORDER BY position, created_at, id) AS next
      FROM matrimony.fee_instalments
     WHERE removed_at IS NULL
)
UPDATE matrimony.fee_instalments i
   SET position = n.next
  FROM numbered n
 WHERE (i.agency_id, i.id) = (n.agency_id, n.id) AND i.position <> n.next;

ALTER TABLE matrimony.fee_instalments FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_requests FORCE ROW LEVEL SECURITY;

GRANT DELETE ON matrimony.client_agreements TO matrimony_runtime;
