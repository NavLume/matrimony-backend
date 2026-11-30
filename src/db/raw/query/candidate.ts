import { PREFERENCE_COLUMNS, PROFILE_COLUMNS } from './profile-columns.js';

// A profile with its partner preferences in one row, so a candidate can be scored without a second
// query. A profile with no preferences row reads as having no preferences.
const profileSelect = PROFILE_COLUMNS.map((spec) =>
  spec.kind === 'date'
    ? `to_char(m.${spec.column}, 'YYYY-MM-DD') AS ${spec.column}`
    : `m.${spec.column}`,
).join(', ');
const preferenceSelect = PREFERENCE_COLUMNS.map((spec) =>
  spec.kind === 'list'
    ? `COALESCE(p.${spec.column}, '{}'::text[]) AS ${spec.column}`
    : `p.${spec.column}`,
).join(', ');

const WITH_PREFERENCES = `SELECT m.id, m.member_code, m.status, m.version, m.service_mode, m.owner_account_id, m.assigned_agent_id, m.current_division_code, m.created_at, m.updated_at, ${profileSelect}, ${preferenceSelect}
 FROM matrimony.member_profiles m
 LEFT JOIN matrimony.partner_preferences p ON p.agency_id = m.agency_id AND p.profile_id = m.id`;

// A person is suggested to someone else only when they are themselves ready for matching: identity
// verified and a total fee recorded, or an admin let them through (the migration did that for the
// clients who existed before the rule). Same two steps as `readiness` below, for the candidate.
const CANDIDATE_READY = `(m.matching_override_at IS NOT NULL
     OR (m.verified_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM matrimony.client_agreements ag
                      WHERE ag.agency_id = m.agency_id AND ag.profile_id = m.id AND ag.stage = 'total')))`;

export const candidateQueries = {
  // $1 agency, $2 client. Locks the client's row so two runs for one client go one after the other.
  client: `${WITH_PREFERENCES} WHERE m.agency_id = $1 AND m.id = $2 FOR UPDATE OF m`,

  clientRead: `${WITH_PREFERENCES} WHERE m.agency_id = $1 AND m.id = $2`,

  // $1 agency, $2 client, $3 the client's gender, $4 limit. Published profiles of the other gender
  // that staff have not already released or removed for this client.
  pool: `${WITH_PREFERENCES}
 WHERE m.agency_id = $1 AND m.status = 'active' AND m.id <> $2
   AND m.gender IS NOT NULL AND m.gender <> $3
   AND ${CANDIDATE_READY}
   AND NOT EXISTS (
     SELECT 1 FROM matrimony.client_candidates c
      WHERE c.agency_id = m.agency_id AND c.client_profile_id = $2
        AND c.candidate_profile_id = m.id AND c.state IN ('released', 'removed', 'passed'))
 ORDER BY m.created_at DESC, m.id
 LIMIT $4`,

  // $1 agency, $2 client, then parallel arrays: candidate ids, met, unmet, unknown, criteria (jsonb).
  // A row staff already released or removed is never touched.
  upsert: `INSERT INTO matrimony.client_candidates
   (agency_id, client_profile_id, candidate_profile_id, state, met_count, unmet_count, unknown_count, criteria)
 SELECT $1::uuid, $2::uuid, t.candidate, 'proposed', t.met, t.unmet, t.unknown, t.criteria
   FROM unnest($3::uuid[], $4::int[], $5::int[], $6::int[], $7::jsonb[])
     AS t(candidate, met, unmet, unknown, criteria)
 ON CONFLICT (agency_id, client_profile_id, candidate_profile_id) DO UPDATE
   SET state = 'proposed', met_count = EXCLUDED.met_count, unmet_count = EXCLUDED.unmet_count,
       unknown_count = EXCLUDED.unknown_count, criteria = EXCLUDED.criteria, updated_at = now()
 WHERE matrimony.client_candidates.state IN ('proposed', 'lapsed')`,

  // $1 agency, $2 client, $3 the candidates that stay proposed. The other proposals lapse.
  lapse: `UPDATE matrimony.client_candidates SET state = 'lapsed', updated_at = now()
 WHERE agency_id = $1 AND client_profile_id = $2 AND state = 'proposed'
   AND candidate_profile_id <> ALL($3::uuid[])`,

  // $1 agency, $2 client, $3 state, $4 limit. Best fit first, the same order the run ranks by.
  list: `SELECT c.candidate_profile_id, c.state, c.met_count, c.unmet_count, c.unknown_count, c.criteria,
        c.proposed_at, m.member_code, m.full_name, to_char(m.date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
        m.profession_code, m.occupation_code, m.current_district_code, m.religion_code,
        m.marital_status, m.status AS profile_status,
        x.status AS connection_status,
        c.pass_reason, c.passed_at, c.passed_by_client, pb.display_name AS passed_by_name,
        c.pass_requested_at, c.pass_request_reason,
        CASE WHEN x.sender_profile_id = c.client_profile_id THEN 'sent' ELSE 'received' END AS connection_direction
   FROM matrimony.client_candidates c
   JOIN matrimony.member_profiles m ON m.agency_id = c.agency_id AND m.id = c.candidate_profile_id
   LEFT JOIN matrimony.accounts pb ON pb.agency_id = c.agency_id AND pb.id = c.passed_by
   LEFT JOIN matrimony.interests x ON x.agency_id = c.agency_id AND x.status <> 'withdrawn'
        AND ((x.sender_profile_id = c.client_profile_id AND x.recipient_profile_id = c.candidate_profile_id)
          OR (x.recipient_profile_id = c.client_profile_id AND x.sender_profile_id = c.candidate_profile_id))
  WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = $3
  ORDER BY c.unmet_count, c.met_count DESC, c.unknown_count, m.created_at DESC, c.candidate_profile_id
  LIMIT $4`,

  // $1 agency, $2 client. Where the client stands on the two steps before matching starts.
  readiness: `SELECT (m.verified_at IS NOT NULL) AS verified,
   EXISTS (SELECT 1 FROM matrimony.client_agreements a
            WHERE a.agency_id = m.agency_id AND a.profile_id = m.id AND a.stage = 'total') AS agreed,
   m.matching_override_at, m.matching_override_reason, acc.display_name AS override_by
 FROM matrimony.member_profiles m
 LEFT JOIN matrimony.accounts acc ON acc.agency_id = m.agency_id AND acc.id = m.matching_override_by
 WHERE m.agency_id = $1 AND m.id = $2`,

  // $1 agency, $2 client, $3 who, $4 why.
  setOverride: `UPDATE matrimony.member_profiles
   SET matching_override_at = now(), matching_override_by = $3, matching_override_reason = $4
 WHERE agency_id = $1 AND id = $2`,

  // $1 agency, $2 client.
  settings: `SELECT cap, visible_fields, allow_code_search FROM matrimony.client_release_settings
 WHERE agency_id = $1 AND client_profile_id = $2`,

  // $1 agency, $2 client, $3 cap, $4 fields, $5 who, $6 whether the filter box has a member code field.
  saveSettings: `INSERT INTO matrimony.client_release_settings
   (agency_id, client_profile_id, cap, visible_fields, updated_by, allow_code_search)
 VALUES ($1, $2, $3, $4::text[], $5, $6::boolean)
 ON CONFLICT (agency_id, client_profile_id) DO UPDATE
   SET cap = EXCLUDED.cap, visible_fields = EXCLUDED.visible_fields,
       updated_by = EXCLUDED.updated_by, allow_code_search = EXCLUDED.allow_code_search,
       updated_at = now()`,

  // $1 agency. Published clients that have a gender, which is what a list needs. For the nightly refresh.
  activeClients: `SELECT id FROM matrimony.member_profiles
 WHERE agency_id = $1 AND status = 'active' AND gender IS NOT NULL ORDER BY id`,

  // $1 agency, $2 job name, $3 now, $4 the start of today. Claims today's run: true for the one
  // process that gets it, false for everyone after, so a restart or a second process never repeats it.
  claimJob: `INSERT INTO matrimony.job_runs (agency_id, name, last_run_at) VALUES ($1, $2, $3::timestamptz)
 ON CONFLICT (agency_id, name) DO UPDATE SET last_run_at = EXCLUDED.last_run_at
   WHERE matrimony.job_runs.last_run_at < $4::timestamptz
 RETURNING 1`,

  // $1 agency, $2 client.
  releasedCount: `SELECT count(*)::int AS n FROM matrimony.client_candidates
 WHERE agency_id = $1 AND client_profile_id = $2 AND state = 'released'`,

  // $1 agency, $2 client, $3 the asked-for candidates. Those still proposed whose profile is still published.
  releasable: `SELECT c.candidate_profile_id AS id FROM matrimony.client_candidates c
   JOIN matrimony.member_profiles m ON m.agency_id = c.agency_id AND m.id = c.candidate_profile_id
  WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = 'proposed'
    AND m.status = 'active' AND ${CANDIDATE_READY} AND c.candidate_profile_id = ANY($3::uuid[])`,

  // $1 agency, $2 client, $3 candidates, $4 who. Only what is still proposed moves.
  markReleased: `UPDATE matrimony.client_candidates
   SET state = 'released', decided_by = $4, decided_at = now(), updated_at = now()
 WHERE agency_id = $1 AND client_profile_id = $2 AND state = 'proposed'
   AND candidate_profile_id = ANY($3::uuid[]) RETURNING candidate_profile_id AS id`,

  // The same arguments. Anything proposed, lapsed, released or passed can be removed; removed stays removed.
  markRemoved: `UPDATE matrimony.client_candidates
   SET state = 'removed', decided_by = $4, decided_at = now(), updated_at = now(),
       pass_requested_at = NULL, pass_request_reason = NULL
 WHERE agency_id = $1 AND client_profile_id = $2 AND state IN ('proposed', 'lapsed', 'released', 'passed')
   AND candidate_profile_id = ANY($3::uuid[]) RETURNING candidate_profile_id AS id`,

  // $1 agency, $2 owner account. The member's own profile (one per owner in practice; the oldest wins).
  ownProfile: `SELECT id, status FROM matrimony.member_profiles
 WHERE agency_id = $1 AND owner_account_id = $2 ORDER BY created_at, id LIMIT 1`,

  // $1 agency, $2 client, $3 candidate. Where the row stands, locked, and whether a request between the two is alive
  // (asked, waiting or accepted): a profile with a live proposal is answered through that proposal, never passed.
  passTarget: `SELECT c.state, c.pass_requested_at, c.pass_request_reason,
        EXISTS (SELECT 1 FROM matrimony.interests x
                 WHERE x.agency_id = c.agency_id AND x.status IN ('in_review', 'pending', 'accepted')
                   AND ((x.sender_profile_id = c.client_profile_id AND x.recipient_profile_id = c.candidate_profile_id)
                     OR (x.sender_profile_id = c.candidate_profile_id AND x.recipient_profile_id = c.client_profile_id)))
          AS live
   FROM matrimony.client_candidates c
  WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.candidate_profile_id = $3
  FOR UPDATE OF c`,

  // $1 agency, $2 client, $3 candidate, $4 reason or null, $5 who, $6 whether the client did it themselves.
  markPassed: `UPDATE matrimony.client_candidates
   SET state = 'passed', pass_reason = $4::text, passed_by = $5, passed_at = now(), passed_by_client = $6::boolean,
       pass_requested_at = NULL, pass_request_reason = NULL, updated_at = now()
 WHERE agency_id = $1 AND client_profile_id = $2 AND candidate_profile_id = $3 AND state = 'released'`,

  // $1 agency, $2 client, $3 candidate, $4 reason or null. The member's "no, thank you", waiting for their agent.
  markPassRequested: `UPDATE matrimony.client_candidates
   SET pass_requested_at = now(), pass_request_reason = $4::text, updated_at = now()
 WHERE agency_id = $1 AND client_profile_id = $2 AND candidate_profile_id = $3 AND state = 'released'
   AND pass_requested_at IS NULL
 RETURNING candidate_profile_id AS id`,

  // $1 agency, $2 client, $3 candidate. The agent turned the member's answer down: the profile stays in the window.
  clearPassRequest: `UPDATE matrimony.client_candidates
   SET pass_requested_at = NULL, pass_request_reason = NULL, updated_at = now()
 WHERE agency_id = $1 AND client_profile_id = $2 AND candidate_profile_id = $3 AND pass_requested_at IS NOT NULL
 RETURNING candidate_profile_id AS id`,

  // $1 agency, $2 agent (null: every client). Members' answers waiting for staff, oldest first.
  passRequests: `SELECT c.client_profile_id, cl.member_code AS client_code, cl.full_name AS client_name,
        c.candidate_profile_id, ca.member_code AS candidate_code, c.pass_requested_at, c.pass_request_reason
   FROM matrimony.client_candidates c
   JOIN matrimony.member_profiles cl ON cl.agency_id = c.agency_id AND cl.id = c.client_profile_id
   JOIN matrimony.member_profiles ca ON ca.agency_id = c.agency_id AND ca.id = c.candidate_profile_id
  WHERE c.agency_id = $1 AND c.pass_requested_at IS NOT NULL
    AND ($2::uuid IS NULL OR cl.assigned_agent_id = $2::uuid)
  ORDER BY c.pass_requested_at, c.client_profile_id
  LIMIT 200`,

  // $1 agency, $2 client. The profiles the client said no to (theirs, or recorded by staff), newest first.
  passedOwn: `SELECT c.candidate_profile_id, m.profession_code, m.current_district_code,
        date_part('year', age(m.date_of_birth))::int AS age, c.passed_at, c.passed_by_client
   FROM matrimony.client_candidates c
   JOIN matrimony.member_profiles m ON m.agency_id = c.agency_id AND m.id = c.candidate_profile_id
  WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = 'passed'
  ORDER BY c.passed_at DESC
  LIMIT 100`,

  // $1 agency, $2 client, $3 candidate. The member opened a profile in their window: kept once, the first time.
  markSeen: `UPDATE matrimony.client_candidates SET seen_at = now()
 WHERE agency_id = $1 AND client_profile_id = $2 AND candidate_profile_id = $3 AND state = 'released'
   AND seen_at IS NULL`,

  // $1 agency, $2 client, $3 candidate, $4 who. Back into the window; only while the profile is still published.
  markUnpassed: `UPDATE matrimony.client_candidates c
   SET state = 'released', pass_reason = NULL, passed_by = NULL, passed_at = NULL, passed_by_client = NULL,
       decided_by = $4, decided_at = now(), updated_at = now()
  FROM matrimony.member_profiles m
 WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.candidate_profile_id = $3 AND c.state = 'passed'
   AND m.agency_id = c.agency_id AND m.id = c.candidate_profile_id AND m.status = 'active'
 RETURNING c.candidate_profile_id AS id`,
};
