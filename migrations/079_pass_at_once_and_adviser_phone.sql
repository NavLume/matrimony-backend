-- Two owner decisions of 30 November 2026 (evening), after reading the member UX spec again.
--
-- 1. A member's "no, thank you" takes effect at once again: no review by the agent (reverses migration 077). Any answer
--    still waiting is applied now as the member's own pass, with the reason and time they gave, so no member's "no" is
--    lost. Then the two request columns, their checks and index go.
UPDATE matrimony.client_candidates c
   SET state = 'passed',
       pass_reason = c.pass_request_reason,
       passed_at = c.pass_requested_at,
       passed_by = p.owner_account_id,
       passed_by_client = true,
       pass_requested_at = NULL,
       pass_request_reason = NULL,
       updated_at = now()
  FROM matrimony.member_profiles p
 WHERE p.agency_id = c.agency_id AND p.id = c.client_profile_id
   AND c.pass_requested_at IS NOT NULL AND p.owner_account_id IS NOT NULL;

-- A waiting answer without an owner cannot exist (only members ask), but clear any so the columns can go.
UPDATE matrimony.client_candidates
   SET pass_requested_at = NULL, pass_request_reason = NULL
 WHERE pass_requested_at IS NOT NULL;

DROP INDEX matrimony.client_candidates_pass_requested;
ALTER TABLE matrimony.client_candidates
    DROP CONSTRAINT client_candidates_pass_request_only_released,
    DROP CONSTRAINT client_candidates_pass_request_reason_needs_request,
    DROP COLUMN pass_requested_at,
    DROP COLUMN pass_request_reason;

-- 2. A member's Call sheet shows their own adviser's number (spec OD4). The admin writes each staff member's work
--    number on the Staff page. The column exists since migration 063 (with its E.164 check) and has stayed empty since
--    064 took the write right away; the public site still never shows it (visitors see only the branch number).
GRANT UPDATE (work_phone) ON matrimony.accounts TO matrimony_runtime;
