-- Flexible instalments (owner, 7 December 2026). The agent agrees the fee with the client on a call and sets any
-- number of instalments, each with a name the agent types ("Registration fee", "Second part", ...), an amount and an
-- optional due date. The agent opens each instalment for payment when it is due; the first is open from the start.
--
-- The first instalment is the fee before matching (the search starts when it is paid, as before), and the others
-- are the fee after it, so the readiness rule, the journey and the reports keep reading `client_agreements`
-- (`registration` = first instalment, `success` = the rest, `total` = all) and the request `stage`
-- (`registration` for the first, `success` for the others). An instalment's request is its payment window: no
-- request = not opened yet.
--
-- Existing fee plans (a `registration` and a `total` agreement) become two instalments named "Registration fee" and
-- "Success fee" (only those above zero); their requests are joined to them. Payments and receipts are unchanged.

CREATE TABLE matrimony.fee_instalments (
    agency_id uuid NOT NULL REFERENCES matrimony.agencies(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    profile_id uuid NOT NULL,
    position smallint NOT NULL CHECK (position BETWEEN 1 AND 20),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
    amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 100000000),
    due_on date,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid,
    updated_at timestamptz,
    removed_at timestamptz,
    PRIMARY KEY (agency_id, id),
    FOREIGN KEY (agency_id, profile_id) REFERENCES matrimony.member_profiles(agency_id, id),
    FOREIGN KEY (agency_id, created_by) REFERENCES matrimony.accounts(agency_id, id),
    FOREIGN KEY (agency_id, updated_by) REFERENCES matrimony.accounts(agency_id, id)
);
-- Positions are kept unique by the service under the profile lock (a plan save may move several at once).
CREATE INDEX fee_instalments_by_profile ON matrimony.fee_instalments (agency_id, profile_id, position)
    WHERE removed_at IS NULL;

ALTER TABLE matrimony.fee_instalments ENABLE ROW LEVEL SECURITY;
ALTER TABLE matrimony.fee_instalments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON matrimony.fee_instalments
    USING (agency_id = matrimony.current_agency_id())
    WITH CHECK (agency_id = matrimony.current_agency_id());
GRANT SELECT, INSERT ON matrimony.fee_instalments TO matrimony_runtime;
GRANT UPDATE (position, name, amount, due_on, updated_by, updated_at, removed_at)
    ON matrimony.fee_instalments TO matrimony_runtime;

-- A request may belong to an instalment. Several later instalments can be open at once, all of stage `success`, so
-- "one active request per stage" now holds only for requests without an instalment (older ones).
ALTER TABLE matrimony.payment_requests ADD COLUMN instalment_id uuid;
ALTER TABLE matrimony.payment_requests
    ADD CONSTRAINT payment_requests_instalment_fk
    FOREIGN KEY (agency_id, instalment_id) REFERENCES matrimony.fee_instalments(agency_id, id);
DROP INDEX matrimony.payment_requests_one_active_stage;
CREATE UNIQUE INDEX payment_requests_one_active_stage ON matrimony.payment_requests (agency_id, profile_id, stage)
    WHERE status <> 'cancelled' AND instalment_id IS NULL;
CREATE UNIQUE INDEX payment_requests_one_active_instalment ON matrimony.payment_requests (agency_id, instalment_id)
    WHERE status <> 'cancelled' AND instalment_id IS NOT NULL;
GRANT INSERT (instalment_id) ON matrimony.payment_requests TO matrimony_runtime;

-- Existing fee plans become instalments.
ALTER TABLE matrimony.fee_instalments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_requests NO FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.client_agreements NO FORCE ROW LEVEL SECURITY;

WITH plans AS (
    SELECT r.agency_id, r.profile_id, r.amount AS before_match, COALESCE(s.amount, 0) AS after_match,
           r.set_by
      FROM matrimony.client_agreements r
      JOIN matrimony.client_agreements t
        ON (t.agency_id, t.profile_id) = (r.agency_id, r.profile_id) AND t.stage = 'total'
      LEFT JOIN matrimony.client_agreements s
        ON (s.agency_id, s.profile_id) = (r.agency_id, r.profile_id) AND s.stage = 'success'
     WHERE r.stage = 'registration'
), parts AS (
    SELECT agency_id, profile_id, set_by, 'registration' AS stage, 'Registration fee' AS name,
           before_match AS amount, 1 AS sort
      FROM plans WHERE before_match > 0
    UNION ALL
    SELECT agency_id, profile_id, set_by, 'success', 'Success fee', after_match, 2
      FROM plans WHERE after_match > 0
), numbered AS (
    SELECT *, row_number() OVER (PARTITION BY agency_id, profile_id ORDER BY sort) AS position FROM parts
), inserted AS (
    INSERT INTO matrimony.fee_instalments (agency_id, profile_id, position, name, amount, created_by)
    SELECT agency_id, profile_id, position, name, amount, set_by FROM numbered
    RETURNING agency_id, id, profile_id, position
)
UPDATE matrimony.payment_requests q
   SET instalment_id = i.id
  FROM inserted i JOIN numbered n USING (agency_id, profile_id, position)
 WHERE (q.agency_id, q.profile_id) = (i.agency_id, i.profile_id) AND q.stage = n.stage
   AND q.status <> 'cancelled';

ALTER TABLE matrimony.fee_instalments FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.payment_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE matrimony.client_agreements FORCE ROW LEVEL SECURITY;
