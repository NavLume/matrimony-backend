import { WITH_PREFERENCES } from './candidate.js';

/** An approved photo exists for the profile `id` of the outer row. */
const HAS_PHOTO = (alias: string) => `EXISTS (SELECT 1 FROM matrimony.profile_photos ph
     WHERE ph.agency_id = ${alias}.agency_id AND ph.profile_id = ${alias}.id AND ph.status = 'published')`;

/** The Bangladesh day a view counts on. */
const BD_DAY = `(now() AT TIME ZONE 'Asia/Dhaka')::date`;

export const trialQueries = {
  // $1 agency, $2 client, $3 the client's gender, $4 limit. Published profiles of the other gender that a trial may
  // show, with the visibility answer and whether an approved photo exists (both read by the rules, never returned).
  pool: `SELECT p.*, x.visibility_choice, x.verified_at IS NOT NULL AS verified, ${HAS_PHOTO('x')} AS has_photo
 FROM (${WITH_PREFERENCES}
        WHERE m.agency_id = $1 AND m.status = 'active' AND m.id <> $2
          AND m.gender IS NOT NULL AND m.gender <> $3
        LIMIT $4) p
 JOIN matrimony.member_profiles x ON x.agency_id = $1 AND x.id = p.id`,

  // $1 agency, $2 client. The client's picks with what makes one stale (the person is no longer published).
  picks: `SELECT t.slot, t.candidate_profile_id, t.picked_by, to_char(t.picked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS picked_at,
        a.display_name AS picked_by_name, c.status AS candidate_status
   FROM matrimony.trial_picks t
   JOIN matrimony.member_profiles c ON c.agency_id = t.agency_id AND c.id = t.candidate_profile_id
   LEFT JOIN matrimony.accounts a ON a.agency_id = t.agency_id AND a.id = t.picked_by
  WHERE t.agency_id = $1 AND t.client_profile_id = $2
  ORDER BY t.slot`,

  // $1 agency, $2 client, $3 slot, $4 candidate, $5 who (null = the system). A new pick, or a replacement in its slot.
  setPick: `INSERT INTO matrimony.trial_picks (agency_id, client_profile_id, slot, candidate_profile_id, picked_by)
 VALUES ($1, $2, $3, $4, $5)
 ON CONFLICT (agency_id, client_profile_id, slot) DO UPDATE
   SET candidate_profile_id = EXCLUDED.candidate_profile_id, picked_by = EXCLUDED.picked_by, picked_at = now()`,

  // $1 agency, $2 profile ids. What the cards and the adviser's list show of each picked person.
  people: `SELECT m.id, m.member_code, m.full_name, to_char(m.date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
        m.highest_degree_code, m.visibility_choice, m.status, m.gender, m.verified_at IS NOT NULL AS verified,
        ${HAS_PHOTO('m')} AS has_photo
   FROM matrimony.member_profiles m
  WHERE m.agency_id = $1 AND m.id = ANY($2::uuid[])`,

  // $1 agency, $2 profile ids. The profile and preferences of each, for the generic facts a card shows.
  details: `${WITH_PREFERENCES} WHERE m.agency_id = $1 AND m.id = ANY($2::uuid[])`,

  // $1 agency, $2 member code.
  byCode: `SELECT id FROM matrimony.member_profiles WHERE agency_id = $1 AND member_code = $2`,

  // $1 agency, $2 the client (viewer). Their member code and whether their identity is verified.
  viewer: `SELECT member_code, verified_at IS NOT NULL AS verified
   FROM matrimony.member_profiles WHERE agency_id = $1 AND id = $2`,

  // $1 agency, $2 viewer, then parallel arrays: viewed ids, photo kinds. One row per person per Bangladesh day.
  logViews: `INSERT INTO matrimony.trial_views (agency_id, viewer_profile_id, viewed_profile_id, view_date, photo)
 SELECT $1::uuid, $2::uuid, v.viewed, ${BD_DAY}, v.photo
   FROM unnest($3::uuid[], $4::text[]) AS v(viewed, photo)
 ON CONFLICT (agency_id, viewer_profile_id, viewed_profile_id, view_date) DO UPDATE
   SET times = matrimony.trial_views.times + 1, last_seen_at = now(), photo = EXCLUDED.photo`,

  // $1 agency, $2 viewer. On how many days they looked at each person.
  viewedDays: `SELECT viewed_profile_id, count(*)::int AS days FROM matrimony.trial_views
  WHERE agency_id = $1 AND viewer_profile_id = $2 GROUP BY viewed_profile_id`,

  // $1 agency, $2 profile. The photo a trial card shows: the main approved one.
  photo: `SELECT storage_key FROM matrimony.profile_photos
  WHERE agency_id = $1 AND profile_id = $2 AND status = 'published'
  ORDER BY is_primary DESC, sort_order, created_at LIMIT 1`,
};
