// Client management's SQL. Writes to a profile itself (its content, its status) go through the
// profile queries; this is the list, the lookups around it and the assignment.
// What `clientStep` (bo/client-step.ts) needs to say where a client stands. Same sources as the
// member's journey (query/journey-state.ts), read for every row of a page.
const STEP_FACTS = `p.owner_account_id IS NULL AS assisted,
 p.matching_override_at IS NOT NULL AS override,
 EXISTS (SELECT 1 FROM matrimony.profile_verifications v
   WHERE v.agency_id = p.agency_id AND v.profile_id = p.id AND v.status = 'pending') AS verification_pending,
 (SELECT g.amount FROM matrimony.client_agreements g
   WHERE g.agency_id = p.agency_id AND g.profile_id = p.id AND g.stage = 'registration') AS before_match,
 (SELECT g.amount FROM matrimony.client_agreements g
   WHERE g.agency_id = p.agency_id AND g.profile_id = p.id AND g.stage = 'success') AS after_match,
 COALESCE((SELECT sum(cp.amount) FROM matrimony.payment_requests r
   JOIN matrimony.client_payments cp ON (cp.agency_id, cp.request_id) = (r.agency_id, r.id)
   WHERE r.agency_id = p.agency_id AND r.profile_id = p.id AND r.stage = 'registration'
     AND r.status = 'confirmed' AND cp.voided_at IS NULL), 0) AS paid_before,
 COALESCE((SELECT sum(cp.amount) FROM matrimony.payment_requests r
   JOIN matrimony.client_payments cp ON (cp.agency_id, cp.request_id) = (r.agency_id, r.id)
   WHERE r.agency_id = p.agency_id AND r.profile_id = p.id AND r.stage = 'success'
     AND r.status = 'confirmed' AND cp.voided_at IS NULL), 0) AS paid_after,
 EXISTS (SELECT 1 FROM matrimony.payment_requests r
   JOIN matrimony.payment_claims c ON (c.agency_id, c.request_id) = (r.agency_id, r.id)
   WHERE r.agency_id = p.agency_id AND r.profile_id = p.id AND r.status = 'claimed'
     AND c.status = 'pending') AS claim_pending,
 EXISTS (SELECT 1 FROM matrimony.payment_requests r
   WHERE r.agency_id = p.agency_id AND r.profile_id = p.id AND r.status = 'open') AS ask_open,
 EXISTS (SELECT 1 FROM matrimony.client_candidates c
   WHERE c.agency_id = p.agency_id AND c.client_profile_id = p.id AND c.state = 'released') AS has_released,
 EXISTS (SELECT 1 FROM matrimony.interests i
   WHERE i.agency_id = p.agency_id AND i.recipient_profile_id = p.id AND i.status = 'in_review') AS proposal_in_review,
 EXISTS (SELECT 1 FROM matrimony.interests i
   WHERE i.agency_id = p.agency_id AND i.recipient_profile_id = p.id AND i.status = 'pending') AS answer_waiting,
 EXISTS (SELECT 1 FROM matrimony.interests i
   WHERE i.agency_id = p.agency_id AND i.status = 'accepted'
     AND (i.sender_profile_id = p.id OR i.recipient_profile_id = p.id)) AS has_connection,
 EXISTS (SELECT 1 FROM matrimony.meetings t JOIN matrimony.interests i
     ON i.agency_id = t.agency_id AND i.id = t.interest_id
   WHERE t.agency_id = p.agency_id AND i.status = 'accepted'
     AND (i.sender_profile_id = p.id OR i.recipient_profile_id = p.id)
     AND t.status IN ('proposed', 'scheduled') AND t.scheduled_at >= now()) AS meeting_upcoming,
 EXISTS (SELECT 1 FROM matrimony.meetings t JOIN matrimony.interests i
     ON i.agency_id = t.agency_id AND i.id = t.interest_id
   WHERE t.agency_id = p.agency_id AND i.status = 'accepted'
     AND (i.sender_profile_id = p.id OR i.recipient_profile_id = p.id)
     AND t.status IN ('proposed', 'scheduled') AND t.scheduled_at < now()) AS meeting_overdue,
 EXISTS (SELECT 1 FROM matrimony.meetings t JOIN matrimony.interests i
     ON i.agency_id = t.agency_id AND i.id = t.interest_id
   WHERE t.agency_id = p.agency_id AND i.status = 'accepted'
     AND (i.sender_profile_id = p.id OR i.recipient_profile_id = p.id)
     AND t.status = 'done') AS meeting_done`;

// A member who registered for someone else with the short form has not named that person yet: until then staff see who
// registered, so a row is never blank.
const ITEM = `p.id, p.member_code,
 COALESCE(NULLIF(p.full_name, ''), (SELECT o.display_name FROM matrimony.accounts o
   WHERE o.agency_id = p.agency_id AND o.id = p.owner_account_id), '') AS full_name, p.status, p.service_mode, p.version, p.updated_at,
 to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position,
 p.assigned_agent_id, a.display_name AS agent_name, p.current_district_code,
 EXISTS (
   SELECT 1 FROM matrimony.profile_reviews r
   WHERE r.agency_id = p.agency_id AND r.profile_id = p.id AND r.status = 'pending'
     AND r.kind IN ('initial_submission', 'field_update')
 ) AS has_pending_review,
 p.verified_at IS NOT NULL AS verified,
 ${STEP_FACTS}`;

/**
 * One page of clients, most recently changed first. $1 agency; $2 the agent whose view this is
 * (an agent sees only their own), or null for an admin; $3 status; $4 service mode; $5 an agent to
 * show (admin filter) or null; $6 true to show only unassigned (admin filter); $7 a LIKE pattern
 * for the name or member code, or null; $8 and $9 the position to continue after; $10 how many.
 */
export const clientListQuery = `SELECT ${ITEM}
 FROM matrimony.member_profiles p
 LEFT JOIN matrimony.accounts a ON a.agency_id = p.agency_id AND a.id = p.assigned_agent_id
 WHERE p.agency_id = $1
   AND ($2::uuid IS NULL OR p.assigned_agent_id = $2)
   AND ($3::text IS NULL OR p.status = $3)
   AND ($4::text IS NULL OR p.service_mode = $4)
   AND ($5::uuid IS NULL OR p.assigned_agent_id = $5)
   AND (NOT $6::boolean OR p.assigned_agent_id IS NULL)
   AND ($7::text IS NULL OR p.full_name ILIKE $7 ESCAPE '\\' OR p.member_code ILIKE $7 ESCAPE '\\'
     OR (p.full_name = '' AND EXISTS (SELECT 1 FROM matrimony.accounts o
       WHERE o.agency_id = p.agency_id AND o.id = p.owner_account_id AND o.display_name ILIKE $7 ESCAPE '\\')))
   AND ($8::timestamptz IS NULL OR (p.updated_at, p.id) < ($8::timestamptz, $9::uuid))
 ORDER BY p.updated_at DESC, p.id DESC
 LIMIT $10`;

/**
 * Where clients stand, for the platform's own panel: no name is read. $1 agency; $2 only these profiles, or null for
 * every client the agency has.
 */
export const clientStepsQuery = `SELECT p.id, p.assigned_agent_id, p.status, p.verified_at IS NOT NULL AS verified,
 ${STEP_FACTS}
 FROM matrimony.member_profiles p
 WHERE p.agency_id = $1 AND p.erased_at IS NULL AND ($2::uuid[] IS NULL OR p.id = ANY($2::uuid[]))`;

/** One client in the list's shape, for the step on the client page. $1 agency, $2 profile. */
export const clientItemQuery = `SELECT ${ITEM}
 FROM matrimony.member_profiles p
 LEFT JOIN matrimony.accounts a ON a.agency_id = p.agency_id AND a.id = p.assigned_agent_id
 WHERE p.agency_id = $1 AND p.id = $2`;

export const clientQueries = {
  // Who looks after a profile and, for a member's own, who the member is.
  meta: `SELECT p.service_mode, p.assigned_agent_id, a.display_name AS agent_name,
 p.owner_account_id, o.display_name AS owner_name
 FROM matrimony.member_profiles p
 LEFT JOIN matrimony.accounts a ON a.agency_id = p.agency_id AND a.id = p.assigned_agent_id
 LEFT JOIN matrimony.accounts o ON o.agency_id = p.agency_id AND o.id = p.owner_account_id
 WHERE p.agency_id = $1 AND p.id = $2`,

  staff: `SELECT id, display_name, email, role, status, branch_slug, work_phone,
       (SELECT count(*)::int FROM matrimony.member_profiles p
         WHERE p.agency_id = a.agency_id AND p.assigned_agent_id = a.id) AS client_count
  FROM matrimony.accounts a
 WHERE a.agency_id = $1 AND a.role IN ('admin', 'agent') ORDER BY a.role, a.display_name`,
  staffMember: `SELECT id, display_name, email, role, status, branch_slug, work_phone,
       (SELECT count(*)::int FROM matrimony.member_profiles p
         WHERE p.agency_id = a.agency_id AND p.assigned_agent_id = a.id) AS client_count
  FROM matrimony.accounts a
 WHERE a.agency_id = $1 AND a.id = $2 AND a.role IN ('admin', 'agent')`,

  // $1 agency, $2 account, $3 the new status. Only staff, and only between active and disabled.
  // $1 agency, $2 account, $3 branch slug or null.
  setBranch: `UPDATE matrimony.accounts SET branch_slug = $3::text
 WHERE agency_id = $1 AND id = $2 AND role IN ('admin', 'agent')`,

  // $1 agency, $2 account, $3 phone (E.164) or null.
  setWorkPhone: `UPDATE matrimony.accounts SET work_phone = $3::text
 WHERE agency_id = $1 AND id = $2 AND role IN ('admin', 'agent')`,

  // $1 agency. The stored public site settings, for the office (branch) list.
  publicConfig: `SELECT public_config FROM matrimony.agencies WHERE id = $1`,

  setStatus: `UPDATE matrimony.accounts SET status = $3
 WHERE agency_id = $1 AND id = $2 AND role IN ('admin', 'agent')
   AND status IN ('active', 'disabled') AND status <> $3 RETURNING id`,
  activeAdmins: `SELECT count(*)::int AS n FROM matrimony.accounts
 WHERE agency_id = $1 AND role = 'admin' AND status = 'active'`,

  // Everything one agent looks after goes to another (or to nobody), and each move is recorded.
  // $1 agency, $2 from, $3 to or null, $4 who.
  handOver: `WITH moved AS (
    UPDATE matrimony.member_profiles SET assigned_agent_id = $3::uuid
     WHERE agency_id = $1 AND assigned_agent_id = $2 RETURNING id
  ), recorded AS (
    INSERT INTO matrimony.client_assignments (agency_id, profile_id, from_agent_id, to_agent_id, changed_by_account_id, reason)
    SELECT $1, id, $2, $3::uuid, $4, 'handed_over' FROM moved RETURNING profile_id
  ), told AS (
    INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
    SELECT $1, $3::uuid, 'client-assigned:' || id::text || ':' || gen_random_uuid()::text, 'client.assigned',
           jsonb_build_object('forProfileId', id, 'aboutProfileId', id)
      FROM moved WHERE $3::uuid IS NOT NULL AND $3::uuid IS DISTINCT FROM $4::uuid
    RETURNING 1
  ), told_clients AS (
    -- Each client who signs in is told who looks after them now.
    INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
    SELECT $1, p.owner_account_id, 'client-update:' || p.id::text || ':' || gen_random_uuid()::text, 'client.update',
           jsonb_build_object('forProfileId', p.id, 'aboutProfileId', p.id, 'what', 'agent_assigned',
                              'name', a.display_name, 'role', 'agent')
      FROM moved m
      JOIN matrimony.member_profiles p ON p.agency_id = $1 AND p.id = m.id AND p.owner_account_id IS NOT NULL
      JOIN matrimony.accounts a ON a.agency_id = $1 AND a.id = $3::uuid
     WHERE $3::uuid IS NOT NULL AND p.owner_account_id IS DISTINCT FROM $4::uuid
    RETURNING 1
  )
  SELECT profile_id FROM recorded`,

  // $1 agency, $2 profile, $3 from, $4 to, $5 who. The new agent is told, unless they did it themselves.
  recordAssignment: `WITH recorded AS (
    INSERT INTO matrimony.client_assignments
     (agency_id, profile_id, from_agent_id, to_agent_id, changed_by_account_id, reason)
     VALUES ($1, $2, $3, $4::uuid, $5, 'assigned')
  )
  INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
  SELECT $1, $4::uuid, 'client-assigned:' || $2::uuid::text || ':' || gen_random_uuid()::text, 'client.assigned',
         jsonb_build_object('forProfileId', $2::uuid, 'aboutProfileId', $2::uuid)
   WHERE $4::uuid IS NOT NULL AND $4::uuid IS DISTINCT FROM $5::uuid`,

  // $1 agency, $2 profile. Newest first.
  assignments: `SELECT x.id, x.created_at, x.reason,
       f.id AS from_id, f.display_name AS from_name,
       t.id AS to_id, t.display_name AS to_name,
       b.id AS by_id, b.display_name AS by_name
  FROM matrimony.client_assignments x
  LEFT JOIN matrimony.accounts f ON f.agency_id = x.agency_id AND f.id = x.from_agent_id
  LEFT JOIN matrimony.accounts t ON t.agency_id = x.agency_id AND t.id = x.to_agent_id
  LEFT JOIN matrimony.accounts b ON b.agency_id = x.agency_id AND b.id = x.changed_by_account_id
 WHERE x.agency_id = $1 AND x.profile_id = $2
 ORDER BY x.created_at DESC, x.id DESC`,

  // Changes who looks after a profile, nothing else (the database does not raise the profile's
  // version for this, so requests waiting for review stay valid).
  // Locks the profile and says who looked after it, so the change that follows is recorded against
  // the right "from" even when two admins act at once.
  assignee: `SELECT assigned_agent_id FROM matrimony.member_profiles
 WHERE agency_id = $1 AND id = $2 FOR UPDATE`,
  assign: `UPDATE matrimony.member_profiles SET assigned_agent_id = $3
 WHERE agency_id = $1 AND id = $2 RETURNING id`,
};
