import {
  CONTACT_COLUMNS,
  PREFERENCE_COLUMNS,
  PROFILE_COLUMNS,
  type ColumnSpec,
} from './profile-columns.js';

// A date column is read as plain text so the driver never turns it into a timezone-shifted Date.
const selectList = (specs: readonly ColumnSpec[]) =>
  specs
    .map((spec) =>
      spec.kind === 'date'
        ? `to_char(${spec.column}, 'YYYY-MM-DD') AS ${spec.column}`
        : spec.column,
    )
    .join(', ');

const names = (specs: readonly ColumnSpec[]) => specs.map((spec) => spec.column).join(', ');
const marks = (specs: readonly ColumnSpec[], first: number) =>
  specs.map((_, index) => `$${first + index}`).join(', ');
const assignments = (specs: readonly ColumnSpec[], first: number) =>
  specs.map((spec, index) => `${spec.column} = $${first + index}`).join(', ');
const upsertSet = (specs: readonly ColumnSpec[]) =>
  specs.map((spec) => `${spec.column} = EXCLUDED.${spec.column}`).join(', ');

const REVIEW_COLUMNS =
  'id, kind, status, base_profile_version, proposed_changes, reviewer_notes, reviewed_at, created_at';
const PROFILE_REVIEW_KINDS = "kind IN ('initial_submission', 'field_update')";

const SELECT_PROFILE = `SELECT id, member_code, status, version, service_mode, owner_account_id, assigned_agent_id, current_division_code, created_at, updated_at, ${selectList(PROFILE_COLUMNS)}
 FROM matrimony.member_profiles`;
const byOwner = `${SELECT_PROFILE} WHERE agency_id = $1 AND owner_account_id = $2`;
const byId = `${SELECT_PROFILE} WHERE agency_id = $1 AND id = $2`;

export const profileQueries = {
  byOwner,
  // Locks the row so two requests changing the same profile run one after the other.
  byOwnerForUpdate: `${byOwner} FOR UPDATE`,
  byId,
  byIdForUpdate: `${byId} FOR UPDATE`,

  // An assisted client: no owner, created by staff, assigned to an agent.
  // $1 agency, $2 member code, $3 created by, $4 assigned agent, $5 division, then the columns.
  insertClient: `INSERT INTO matrimony.member_profiles
 (agency_id, member_code, owner_account_id, created_by_account_id, assigned_agent_id, service_mode, current_division_code, ${names(PROFILE_COLUMNS)})
 VALUES ($1, $2, NULL, $3, $4, 'assisted', $5, ${marks(PROFILE_COLUMNS, 6)})
 ON CONFLICT DO NOTHING RETURNING id`,

  // $1 agency, $2 member code, $3 owner (also the creator), $4 division, then the columns.
  insert: `INSERT INTO matrimony.member_profiles
 (agency_id, member_code, owner_account_id, created_by_account_id, current_division_code, ${names(PROFILE_COLUMNS)})
 VALUES ($1, $2, $3, $3, $4, ${marks(PROFILE_COLUMNS, 5)})
 ON CONFLICT DO NOTHING RETURNING id`,

  // $1 agency, $2 profile, $3 status, $4 division, then the columns.
  updateContent: `UPDATE matrimony.member_profiles SET status = $3, current_division_code = $4, ${assignments(PROFILE_COLUMNS, 5)}
 WHERE agency_id = $1 AND id = $2`,
  updateStatus: `UPDATE matrimony.member_profiles SET status = $3 WHERE agency_id = $1 AND id = $2`,

  /**
   * A profile that is no longer published (matched, paused or closed) takes every request that is
   * still waiting, to or from it, out of play: they become withdrawn. Each person who had asked it is
   * told, in their inbox (or their agent is, for a client with no login). $1 agency, $2 the profile,
   * $3 the inbox template: interest.matched or interest.unavailable. Returns the requests withdrawn.
   */
  withdrawOpenRequests: `WITH gone AS (
    UPDATE matrimony.interests SET status = 'withdrawn', updated_at = now()
     WHERE agency_id = $1 AND status IN ('in_review', 'pending')
       AND (sender_profile_id = $2 OR recipient_profile_id = $2)
    RETURNING id, sender_profile_id, recipient_profile_id
  ), told AS (
    INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
    SELECT $1, CASE WHEN s.service_mode = 'self_service' THEN s.owner_account_id ELSE s.assigned_agent_id END,
           'withdrawn-with-profile:' || g.id::text || ':' || gen_random_uuid()::text, $3::text,
           jsonb_build_object('interestId', g.id, 'forProfileId', s.id, 'aboutProfileId', $2::uuid)
      FROM gone g
      JOIN matrimony.member_profiles s ON s.agency_id = $1 AND s.id = g.sender_profile_id
     WHERE g.recipient_profile_id = $2
       AND CASE WHEN s.service_mode = 'self_service' THEN s.owner_account_id ELSE s.assigned_agent_id END IS NOT NULL
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM gone)::int AS withdrawn`,

  // $1 agency, $2 profile. How the profile's mobile number was confirmed, if it was.
  phoneCheck: `SELECT c.phone_e164 AS phone,
       (k.phone_e164 IS NOT NULL AND k.phone_e164 = c.phone_e164) AS by_staff,
       k.confirmed_at,
       EXISTS (SELECT 1 FROM matrimony.member_profiles p
                 JOIN matrimony.accounts a ON a.agency_id = p.agency_id AND a.id = p.owner_account_id
                WHERE p.agency_id = c.agency_id AND p.id = c.profile_id
                  AND a.phone_e164 = c.phone_e164 AND a.phone_verified_at IS NOT NULL) AS by_code
  FROM matrimony.profile_contacts c
  LEFT JOIN matrimony.profile_phone_checks k ON k.agency_id = c.agency_id AND k.profile_id = c.profile_id
 WHERE c.agency_id = $1 AND c.profile_id = $2`,
  // $1 agency, $2 profile, $3 staff member. Marks the number now on the profile as reached.
  confirmPhone: `INSERT INTO matrimony.profile_phone_checks (agency_id, profile_id, phone_e164, confirmed_by)
 SELECT agency_id, profile_id, phone_e164, $3 FROM matrimony.profile_contacts
  WHERE agency_id = $1 AND profile_id = $2 AND phone_e164 IS NOT NULL
 ON CONFLICT (agency_id, profile_id)
 DO UPDATE SET phone_e164 = EXCLUDED.phone_e164, confirmed_by = EXCLUDED.confirmed_by, confirmed_at = now()`,

  contact: `SELECT ${selectList(CONTACT_COLUMNS)} FROM matrimony.profile_contacts WHERE agency_id = $1 AND profile_id = $2`,
  upsertContact: `INSERT INTO matrimony.profile_contacts (agency_id, profile_id, ${names(CONTACT_COLUMNS)})
 VALUES ($1, $2, ${marks(CONTACT_COLUMNS, 3)})
 ON CONFLICT (agency_id, profile_id) DO UPDATE SET ${upsertSet(CONTACT_COLUMNS)}`,

  preferences: `SELECT ${selectList(PREFERENCE_COLUMNS)} FROM matrimony.partner_preferences WHERE agency_id = $1 AND profile_id = $2`,
  upsertPreferences: `INSERT INTO matrimony.partner_preferences (agency_id, profile_id, ${names(PREFERENCE_COLUMNS)})
 VALUES ($1, $2, ${marks(PREFERENCE_COLUMNS, 3)})
 ON CONFLICT (agency_id, profile_id) DO UPDATE SET ${upsertSet(PREFERENCE_COLUMNS)}`,

  insertReview: `INSERT INTO matrimony.profile_reviews
 (agency_id, profile_id, submitted_by_account_id, kind, base_profile_version, proposed_changes)
 VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING ${REVIEW_COLUMNS}`,
  // A biodata staff wrote for a client with no login goes live at once: its review is kept, already approved by
  // the one who sent it (owner decision, 13 December 2026).
  insertApprovedReview: `INSERT INTO matrimony.profile_reviews
 (agency_id, profile_id, submitted_by_account_id, kind, base_profile_version, proposed_changes,
  status, reviewer_account_id, reviewed_at)
 VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'approved', $3, now()) RETURNING ${REVIEW_COLUMNS}`,
  pendingReview: `SELECT ${REVIEW_COLUMNS} FROM matrimony.profile_reviews
 WHERE agency_id = $1 AND profile_id = $2 AND status = 'pending' AND ${PROFILE_REVIEW_KINDS}`,
  cancelReview: `UPDATE matrimony.profile_reviews SET status = 'cancelled', cancelled_at = now()
 WHERE agency_id = $1 AND id = $2 AND status = 'pending'`,
  lastDecision: `SELECT ${REVIEW_COLUMNS} FROM matrimony.profile_reviews
 WHERE agency_id = $1 AND profile_id = $2 AND status IN ('approved', 'rejected') AND ${PROFILE_REVIEW_KINDS}
 ORDER BY reviewed_at DESC LIMIT 1`,
};
