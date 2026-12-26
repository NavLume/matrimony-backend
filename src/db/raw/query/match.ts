import type { VisibleField } from '../../../bo/release.js';

/**
 * The columns a released profile may show, one per field staff can switch on. Only the ones a client
 * is allowed are ever selected, so a hidden value is never even read from the database. Every name
 * here is a fixed identifier written in code, never user input.
 */
const SELECTION: Record<VisibleField, string> = {
  fullName: 'm.full_name',
  age: `to_char(m.date_of_birth, 'YYYY-MM-DD') AS date_of_birth`,
  photo: `EXISTS (SELECT 1 FROM matrimony.profile_photos ph
     WHERE ph.agency_id = m.agency_id AND ph.profile_id = m.id AND ph.status = 'published') AS has_photo,
     (m.photo_privacy = 'blurred' AND NOT EXISTS (SELECT 1 FROM matrimony.interests ac
        WHERE ac.agency_id = m.agency_id AND ac.status = 'accepted'
          AND ((ac.sender_profile_id = $2 AND ac.recipient_profile_id = m.id)
            OR (ac.sender_profile_id = m.id AND ac.recipient_profile_id = $2)))) AS photo_blurred`,
  aboutMe: 'm.about_me',
  professionCode: 'm.profession_code',
  // The detail of an "other" type of work travels with the type itself.
  occupationCode: 'm.occupation_code, m.occupation_detail',
  highestDegreeCode: 'm.highest_degree_code',
  heightCm: 'm.height_cm',
  maritalStatus: 'm.marital_status',
  religionCode: 'm.religion_code',
  currentDistrictCode: 'm.current_district_code',
  originDistrictCode: 'm.origin_district_code',
  monthlyIncomeBandCode: 'm.monthly_income_band_code',
  familyStatusCode: 'm.family_status_code',
  hobbies: 'm.hobbies',
};

/** The columns for the fields given, as a SQL fragment starting with a comma, or nothing. */
export const selectionFor = (visible: readonly VisibleField[]) =>
  visible.length > 0 ? `, ${visible.map((field) => SELECTION[field]).join(', ')}` : '';

const RELEASED = `FROM matrimony.client_candidates c
   JOIN matrimony.member_profiles m ON m.agency_id = c.agency_id AND m.id = c.candidate_profile_id
   LEFT JOIN matrimony.interests x ON x.agency_id = c.agency_id
     AND ((x.sender_profile_id = c.client_profile_id AND x.recipient_profile_id = c.candidate_profile_id)
       OR (x.sender_profile_id = c.candidate_profile_id AND x.recipient_profile_id = c.client_profile_id))
     -- A request still in review is the asker's alone to see: the person asked is not told yet.
     AND (x.status <> 'in_review' OR x.sender_profile_id = c.client_profile_id)
  WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = 'released' AND m.status = 'active'`;

/**
 * The two profiles `a` and `b` (SQL expressions) are a standing match (recorded, not undone). Once matched, both
 * leave every list, but they keep each other: profile, shared contact and chat (owner, 16 December 2026).
 */
export const standingMatch = (
  a: string,
  b: string,
) => `EXISTS (SELECT 1 FROM matrimony.couple_matches k
            WHERE k.agency_id = $1 AND k.undone_at IS NULL
              AND ((k.profile_a = ${a} AND k.profile_b = ${b}) OR (k.profile_a = ${b} AND k.profile_b = ${a})))`;

/**
 * Who a client may look at: someone in their released window, or someone they have an accepted
 * connection with, or someone who asked to connect with them and is waiting for an answer. $1 agency,
 * $2 the client's profile, $3 the other profile. The other profile must be published, except the person the
 * client is matched with, who is the only one a matched client still sees.
 */
export const VIEWABLE = `m.agency_id = $1 AND m.id = $3 AND (m.status = 'active' OR ${standingMatch('$2', 'm.id')})
 AND (NOT EXISTS (SELECT 1 FROM matrimony.member_profiles own
                   WHERE own.agency_id = $1 AND own.id = $2 AND own.status = 'matched')
      OR ${standingMatch('$2', 'm.id')})
 AND (
   EXISTS (SELECT 1 FROM matrimony.client_candidates c
            WHERE c.agency_id = m.agency_id AND c.client_profile_id = $2
              AND c.candidate_profile_id = m.id AND c.state = 'released')
   OR EXISTS (SELECT 1 FROM matrimony.interests x
            WHERE x.agency_id = m.agency_id
              AND ((x.sender_profile_id = $2 AND x.recipient_profile_id = m.id)
                OR (x.sender_profile_id = m.id AND x.recipient_profile_id = $2))
              AND (x.status = 'accepted' OR (x.status = 'pending' AND x.recipient_profile_id = $2))))`;

export const matchQueries = {
  // $1 agency, $2 owner account. The member's own profile.
  ownProfile: `SELECT id, status FROM matrimony.member_profiles WHERE agency_id = $1 AND owner_account_id = $2`,

  // The profile a guardian account looks after, while the guardian link is active. $1 agency, $2 account.
  guardedProfile: `SELECT p.id, p.status FROM matrimony.profile_guardians g
  JOIN matrimony.member_profiles p ON p.agency_id = g.agency_id AND p.id = g.profile_id
 WHERE g.agency_id = $1 AND g.account_id = $2 AND g.status = 'active'`,

  // $1 agency, $2 client profile.
  releasedTotal: `SELECT count(*)::int AS n FROM matrimony.client_candidates c
   JOIN matrimony.member_profiles m ON m.agency_id = c.agency_id AND m.id = c.candidate_profile_id
  WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = 'released' AND m.status = 'active'`,

  /**
   * $1 agency, $2 client, $3 member code, $4 age min, $5 age max, $6 religion, $7 marital status,
   * $8 profession, $9 district, $10 education levels at or above the minimum, $11 cursor time,
   * $12 cursor id, $13 limit, $14 height min, $15 height max, $16 income bands within the range,
   * $17 family statuses at or above the minimum, $18 district of origin.
   */
  page: (visible: readonly VisibleField[]) => `SELECT c.candidate_profile_id AS id, m.member_code,
       to_char(c.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position,
       to_char(c.seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS seen_at,
       x.id AS connection_id, x.status AS connection_status,
       (x.sender_profile_id = c.client_profile_id) AS connection_sent,
       (x.sender_contact_consent_at IS NOT NULL) AS from_shared, (x.recipient_contact_consent_at IS NOT NULL) AS to_shared,
       (m.verified_at IS NOT NULL) AS verified, m.verified_checks, m.managed_for, m.service_mode${selectionFor(visible)}
  ${RELEASED}
    AND ($3::text IS NULL OR m.member_code = $3::text)
    AND ($4::int IS NULL OR m.date_of_birth <= (CURRENT_DATE - make_interval(years => $4::int)))
    AND ($5::int IS NULL OR m.date_of_birth > (CURRENT_DATE - make_interval(years => $5::int + 1)))
    AND ($6::text IS NULL OR m.religion_code = $6::text)
    AND ($7::text IS NULL OR m.marital_status = $7::text)
    AND ($8::text IS NULL OR m.profession_code = $8::text)
    AND ($9::text IS NULL OR m.current_district_code = $9::text)
    AND ($10::text[] IS NULL OR m.highest_degree_code = ANY($10::text[]))
    AND ($14::int IS NULL OR m.height_cm >= $14::int)
    AND ($15::int IS NULL OR m.height_cm <= $15::int)
    AND ($16::text[] IS NULL OR m.monthly_income_band_code = ANY($16::text[]))
    AND ($17::text[] IS NULL OR m.family_status_code = ANY($17::text[]))
    AND ($18::text IS NULL OR m.origin_district_code = $18::text)
    AND ($11::timestamptz IS NULL OR (c.decided_at, c.candidate_profile_id) < ($11::timestamptz, $12::uuid))
  ORDER BY c.decided_at DESC, c.candidate_profile_id DESC
  LIMIT $13`,

  /** $1 agency, $2 client, $3 candidate. The full view of one profile the client may look at. */
  person: (visible: readonly VisibleField[]) => `SELECT m.id, m.member_code,
       (SELECT to_char(cc.seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          FROM matrimony.client_candidates cc
         WHERE cc.agency_id = m.agency_id AND cc.client_profile_id = $2 AND cc.candidate_profile_id = m.id) AS seen_at,
       x.id AS connection_id, x.status AS connection_status,
       (x.sender_profile_id = $2) AS connection_sent,
       (x.sender_contact_consent_at IS NOT NULL) AS from_shared, (x.recipient_contact_consent_at IS NOT NULL) AS to_shared,
       (x.sender_contact_via_adviser IS TRUE) AS from_via_adviser, (x.recipient_contact_via_adviser IS TRUE) AS to_via_adviser,
       (m.verified_at IS NOT NULL) AS verified, m.verified_checks, m.managed_for, m.service_mode${selectionFor(visible)}
  FROM matrimony.member_profiles m
  LEFT JOIN matrimony.interests x ON x.agency_id = m.agency_id
     AND ((x.sender_profile_id = $2 AND x.recipient_profile_id = m.id)
       OR (x.sender_profile_id = m.id AND x.recipient_profile_id = $2))
     AND (x.status <> 'in_review' OR x.sender_profile_id = $2)
 WHERE ${VIEWABLE}`,

  // $1 agency, $2 client, $3 the other person. Everything the other person saved apart from contact and
  // address, for anyone the client may look at (released to them, asking them, or connected; 15 December 2026:
  // a released profile shows the full biodata, since release already needs the client's first payment).
  fullDetails: `SELECT m.weight_kg, m.complexion_code, m.blood_group, m.sect_code, m.country_code, m.nationality_code, m.current_city,
       m.birth_place, m.languages, m.education_history, m.past_jobs, m.home_info,
       m.institution_name, m.field_of_study, m.graduation_year, m.job_title, m.employer_name,
       m.father_name, m.father_occupation, m.father_education, m.father_life_status,
       m.mother_name, m.mother_occupation, m.mother_education, m.mother_life_status,
       m.sibling_count, m.siblings, m.relatives,
       m.religious_practice_code, m.dietary_preference_code, m.smoking_code, m.children_code, m.relocation_code,
       (p.profile_id IS NOT NULL) AS has_preferences, p.age_min, p.age_max, p.height_min_cm, p.height_max_cm,
       p.religion_codes, p.sect_codes, p.marital_status_codes, p.education_min_code, p.occupation_codes,
       p.profession_codes, p.district_codes, p.income_min_band_code, p.income_max_band_code,
       p.family_status_codes, p.complexion_codes, p.religious_practice_codes, p.dietary_preference_codes,
       p.smoking_codes, p.children_codes, p.relocation_codes, p.partner_note
  FROM matrimony.member_profiles m
  LEFT JOIN matrimony.partner_preferences p ON p.agency_id = m.agency_id AND p.profile_id = m.id
 WHERE ${VIEWABLE}`,

  // $1 agency, $2 client profile, $3 candidate. Whether the client may look at this profile at all.
  viewable: `SELECT m.id FROM matrimony.member_profiles m WHERE ${VIEWABLE}`,

  // $1 agency, $2 the client, $3 the other person. The contact details the other person chose to share
  // with the client, only while the connection is accepted. The present address comes with them (owner, 26 December
  // 2026); the permanent address and the birth registration number never do.
  // The number is the contact person's own when they gave one, since it stands beside that person's name.
  sharedContact: `SELECT pc.contact_name, pc.contact_relationship,
          COALESCE(pc.contact_phone_e164, pc.phone_e164) AS phone_e164, pc.email, pc.present_address
   FROM matrimony.interests x
   JOIN matrimony.profile_contacts pc ON pc.agency_id = x.agency_id AND pc.profile_id = $3
  WHERE x.agency_id = $1 AND x.status = 'accepted'
    AND ((x.sender_profile_id = $3 AND x.recipient_profile_id = $2 AND x.sender_contact_consent_at IS NOT NULL)
      OR (x.sender_profile_id = $2 AND x.recipient_profile_id = $3 AND x.recipient_contact_consent_at IS NOT NULL))`,

  // $1 agency, $2 profile. Its main published photo, or the first published one.
  photo: `SELECT storage_key FROM matrimony.profile_photos
 WHERE agency_id = $1 AND profile_id = $2 AND status = 'published'
 ORDER BY is_primary DESC, sort_order, created_at LIMIT 1`,
};
