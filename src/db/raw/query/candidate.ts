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

export const WITH_PREFERENCES = `SELECT m.id, m.member_code, m.status, m.version, m.service_mode, m.owner_account_id, m.assigned_agent_id, m.current_division_code, m.created_at, m.updated_at, ${profileSelect}, ${preferenceSelect}
 FROM matrimony.member_profiles m
 LEFT JOIN matrimony.partner_preferences p ON p.agency_id = m.agency_id AND p.profile_id = m.id`;

// A person is suggested to someone else only when they are themselves ready for matching: the before-match
// fee paid, or an admin let them through (the migration did that for the clients who existed before the rule). Same rule
// as `readiness` below and as `activated` in the member's journey. The ID is optional (owner, 26 December 2026).
// The before-match fee is paid when an amount was agreed for it (zero counts) and the confirmed, not voided payments
// towards it reach that amount. No agreed amount means the fee is not set, so not paid.
const FEE_PAID = `EXISTS (SELECT 1 FROM matrimony.client_agreements fa
     WHERE fa.agency_id = m.agency_id AND fa.profile_id = m.id AND fa.stage = 'registration'
       AND fa.amount <= COALESCE((SELECT sum(fp.amount) FROM matrimony.payment_requests fr
                                   JOIN matrimony.client_payments fp
                                     ON (fp.agency_id, fp.request_id) = (fr.agency_id, fr.id)
                                  WHERE fr.agency_id = m.agency_id AND fr.profile_id = m.id
                                    AND fr.stage = 'registration' AND fr.status = 'confirmed'
                                    AND fp.voided_at IS NULL), 0))`;

const CANDIDATE_READY = `(m.matching_override_at IS NOT NULL OR ${FEE_PAID})`;

export const candidateQueries = {
  // $1 agency, $2 client. Locks the client's row so two runs for one client go one after the other.
  client: `${WITH_PREFERENCES} WHERE m.agency_id = $1 AND m.id = $2 FOR UPDATE OF m`,

  clientRead: `${WITH_PREFERENCES} WHERE m.agency_id = $1 AND m.id = $2`,

  // $1 agency, $2 client, $3 the client's gender, $4 limit, then filters each null when not used: $5 member code,
  // $6 name text (already escaped for LIKE), $7 youngest age, $8 oldest age, $9 religion, $10 district, $11 marital
  // status, $12 profession, $13 education levels allowed, $14 only people who may be shown now. Every published profile
  // of the other gender for staff picking by hand (owner, 15 December 2026), with where it stands for this client.
  // Scored in memory like the pool; newest first so the bound keeps the newest people.
  browse: `SELECT p.*, ${CANDIDATE_READY} AS ready, m.verified_at IS NOT NULL AS verified,
        EXISTS (SELECT 1 FROM matrimony.profile_photos ph
                 WHERE ph.agency_id = m.agency_id AND ph.profile_id = m.id AND ph.status = 'published') AS has_photo,
        c.state AS candidate_state, COALESCE(c.hand_picked, false) AS hand_picked,
        to_char(c.passed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS passed_at_text
 FROM (${WITH_PREFERENCES}
        WHERE m.agency_id = $1 AND m.status = 'active' AND m.id <> $2
          AND m.gender IS NOT NULL AND m.gender <> $3
          AND ($5::text IS NULL OR m.member_code = $5)
          AND ($6::text IS NULL OR m.full_name ILIKE '%' || $6 || '%')
          AND ($7::int IS NULL OR m.date_of_birth <= (current_date - make_interval(years => $7)))
          AND ($8::int IS NULL OR m.date_of_birth > (current_date - make_interval(years => $8 + 1)))
          AND ($9::text IS NULL OR m.religion_code = $9)
          AND ($10::text IS NULL OR m.current_district_code = $10)
          AND ($11::text IS NULL OR m.marital_status = $11)
          AND ($12::text IS NULL OR m.profession_code = $12)
          AND ($13::text[] IS NULL OR m.highest_degree_code = ANY($13::text[]))
          AND (NOT $14::boolean OR ${CANDIDATE_READY})
        ORDER BY m.created_at DESC, m.id
        LIMIT $4) p
 JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = p.id
 LEFT JOIN matrimony.client_candidates c
   ON c.agency_id = $1 AND c.client_profile_id = $2 AND c.candidate_profile_id = p.id`,

  // $1 agency, $2 client, $3 person. Where one person stands, for the full view staff open while choosing. An erased
  // person is not found. No contact detail is read here (see `personContact`).
  personStanding: `SELECT ${CANDIDATE_READY} AS ready, m.verified_at IS NOT NULL AS verified,
        c.state AS candidate_state, COALESCE(c.hand_picked, false) AS hand_picked,
        to_char(c.passed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS passed_at_text,
        ad.id AS adviser_id, ad.display_name AS adviser_name,
        EXISTS (SELECT 1 FROM matrimony.profile_verifications v
                 WHERE v.agency_id = m.agency_id AND v.profile_id = m.id AND v.status = 'pending') AS identity_waiting,
        (SELECT v.doc_type FROM matrimony.profile_verifications v
          WHERE v.agency_id = m.agency_id AND v.profile_id = m.id AND v.status = 'approved' AND m.verified_at IS NOT NULL
          ORDER BY v.decided_at DESC LIMIT 1) AS identity_document,
        ARRAY(SELECT ph.id::text FROM matrimony.profile_photos ph
               WHERE ph.agency_id = m.agency_id AND ph.profile_id = m.id AND ph.status = 'published'
               ORDER BY ph.is_primary DESC, ph.sort_order, ph.created_at) AS photo_ids,
        EXISTS (SELECT 1 FROM matrimony.profile_cvs cv
                 WHERE cv.agency_id = m.agency_id AND cv.profile_id = m.id AND cv.status = 'published') AS has_cv,
        (SELECT count(*)::int FROM matrimony.client_candidates o
          WHERE o.agency_id = m.agency_id AND o.candidate_profile_id = m.id AND o.client_profile_id <> $2
            AND o.state IN ('released', 'passed')) AS shown_to_others,
        (SELECT count(*)::int FROM matrimony.interests x
          WHERE x.agency_id = m.agency_id AND x.status IN ('in_review', 'pending', 'accepted')
            AND m.id IN (x.sender_profile_id, x.recipient_profile_id)) AS open_proposals,
        (SELECT count(*)::int FROM matrimony.meetings g
           JOIN matrimony.interests x ON x.agency_id = g.agency_id AND x.id = g.interest_id
          WHERE g.agency_id = m.agency_id AND g.status <> 'cancelled'
            AND m.id IN (x.sender_profile_id, x.recipient_profile_id)) AS meetings,
        (SELECT a.amount::bigint FROM matrimony.client_agreements a
          WHERE a.agency_id = m.agency_id AND a.profile_id = m.id AND a.stage = 'total') AS total_fee
   FROM matrimony.member_profiles m
   LEFT JOIN matrimony.accounts ad ON ad.agency_id = m.agency_id AND ad.id = m.assigned_agent_id
   LEFT JOIN matrimony.client_candidates c
     ON c.agency_id = m.agency_id AND c.client_profile_id = $2 AND c.candidate_profile_id = m.id
  WHERE m.agency_id = $1 AND m.id = $3 AND m.erased_at IS NULL`,

  // $1 agency, $2 person. What was paid and not cancelled, newest first.
  personPayments: `SELECT p.id, p.stage, p.amount::bigint AS amount, to_char(p.paid_on, 'YYYY-MM-DD') AS paid_on, p.method,
        (SELECT fi.name FROM matrimony.payment_requests r
           JOIN matrimony.fee_instalments fi ON fi.agency_id = r.agency_id AND fi.id = r.instalment_id
          WHERE r.agency_id = p.agency_id AND r.id = p.request_id) AS name
   FROM matrimony.client_payments p
  WHERE p.agency_id = $1 AND p.profile_id = $2 AND p.voided_at IS NULL
  ORDER BY p.paid_on DESC, p.created_at DESC, p.id`,

  // $1 agency, $2 person. Read only for the person's own agent or an admin.
  personContact: `SELECT * FROM matrimony.profile_contacts WHERE agency_id = $1 AND profile_id = $2`,

  // $1 agency, $2 client, $3 the client's gender, $4 candidates. Those of the asked-for people staff may release by
  // hand now: published, the other gender, ready themselves, not already in the window, and never one the client said
  // no to (a pass, or a removal after a pass). A plain removal by staff may be undone this way: staff chose again.
  pickable: `${WITH_PREFERENCES}
 WHERE m.agency_id = $1 AND m.status = 'active' AND m.id <> $2
   AND m.gender IS NOT NULL AND m.gender <> $3
   AND m.id = ANY($4::uuid[])
   AND ${CANDIDATE_READY}
   AND NOT EXISTS (
     SELECT 1 FROM matrimony.client_candidates c
      WHERE c.agency_id = m.agency_id AND c.client_profile_id = $2 AND c.candidate_profile_id = m.id
        AND (c.state IN ('released', 'passed') OR c.passed_at IS NOT NULL))
 FOR SHARE OF m`,

  // $1 agency, $2 client, $3 who, then parallel arrays: candidate ids, met, unmet, unknown, criteria (jsonb).
  // Straight into the window, marked as the agent's own pick. Only a row that is new, proposed, lapsed or removed
  // (with no pass) moves, so a concurrent release or pass is never overwritten.
  handPick: `INSERT INTO matrimony.client_candidates
   (agency_id, client_profile_id, candidate_profile_id, state, met_count, unmet_count, unknown_count, criteria,
    decided_by, decided_at, hand_picked)
 SELECT $1::uuid, $2::uuid, t.candidate, 'released', t.met, t.unmet, t.unknown, t.criteria, $3::uuid, now(), true
   FROM unnest($4::uuid[], $5::int[], $6::int[], $7::int[], $8::jsonb[])
     AS t(candidate, met, unmet, unknown, criteria)
 ON CONFLICT (agency_id, client_profile_id, candidate_profile_id) DO UPDATE
   SET state = 'released', met_count = EXCLUDED.met_count, unmet_count = EXCLUDED.unmet_count,
       unknown_count = EXCLUDED.unknown_count, criteria = EXCLUDED.criteria, decided_by = EXCLUDED.decided_by,
       decided_at = now(), hand_picked = true, updated_at = now()
 WHERE matrimony.client_candidates.state IN ('proposed', 'lapsed', 'removed')
   AND matrimony.client_candidates.passed_at IS NULL
 RETURNING candidate_profile_id AS id`,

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

  // $1 agency, $2 the member's own profile, $3 their gender, $4 limit. Every published profile of the other gender,
  // for the "N profiles fit you" number only: no readiness rule and no release state, because the number answers
  // "who is on the site", never "who may be shown to you". The rows are counted in memory and never returned.
  fitPool: `${WITH_PREFERENCES}
 WHERE m.agency_id = $1 AND m.status = 'active' AND m.id <> $2
   AND m.gender IS NOT NULL AND m.gender <> $3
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
        c.proposed_at, m.member_code, m.verified_at IS NOT NULL AS verified, m.full_name, to_char(m.date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
        m.profession_code, m.occupation_code, m.current_district_code, m.religion_code,
        m.marital_status, m.status AS profile_status,
        x.status AS connection_status,
        c.pass_reason, c.passed_at, c.passed_by_client, pb.display_name AS passed_by_name, c.hand_picked,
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

  // $1 agency, $2 client. Whether the client's fee is paid, which starts matching, and whether their optional ID is checked.
  readiness: `SELECT (m.verified_at IS NOT NULL) AS verified,
   EXISTS (SELECT 1 FROM matrimony.client_agreements a
            WHERE a.agency_id = m.agency_id AND a.profile_id = m.id AND a.stage = 'registration') AS agreed,
   ${FEE_PAID} AS fee_paid,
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
   SET state = 'removed', decided_by = $4, decided_at = now(), updated_at = now()
 WHERE agency_id = $1 AND client_profile_id = $2 AND state IN ('proposed', 'lapsed', 'released', 'passed')
   AND candidate_profile_id = ANY($3::uuid[]) RETURNING candidate_profile_id AS id`,

  // $1 agency, $2 owner account. The member's own profile (one per owner in practice; the oldest wins).
  ownProfile: `SELECT id, status FROM matrimony.member_profiles
 WHERE agency_id = $1 AND owner_account_id = $2 ORDER BY created_at, id LIMIT 1`,

  // $1 agency, $2 client, $3 candidate. Where the row stands, locked, and whether a request between the two is alive
  // (asked, waiting or accepted): a profile with a live proposal is answered through that proposal, never passed.
  passTarget: `SELECT c.state,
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
       updated_at = now()
 WHERE agency_id = $1 AND client_profile_id = $2 AND candidate_profile_id = $3 AND state = 'released'`,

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
