// A photo with the outcome of its newest review: that is what the member sees (waiting,
// approved or rejected with a note). Removed photos are never listed.
const PHOTO_COLUMNS = `p.id, p.storage_key, p.status, p.is_primary, p.created_at,
 r.status AS review_status, r.reviewer_notes`;

const WITH_REVIEW = `FROM matrimony.profile_photos p
 LEFT JOIN LATERAL (
   SELECT status, reviewer_notes FROM matrimony.profile_reviews r
   WHERE r.agency_id = p.agency_id AND r.photo_id = p.id AND r.kind = 'photo_add'
   ORDER BY r.created_at DESC LIMIT 1
 ) r ON true`;

export const photoQueries = {
  // Locks the profile row so two uploads or deletions for one member run one after the other.
  lockProfile: `SELECT id, status FROM matrimony.member_profiles
 WHERE agency_id = $1 AND owner_account_id = $2 FOR UPDATE`,
  findProfile: `SELECT id, status FROM matrimony.member_profiles
 WHERE agency_id = $1 AND owner_account_id = $2`,

  // A client's profile by its id, for the staff who look after the client.
  lockClientProfile: `SELECT id, status, assigned_agent_id FROM matrimony.member_profiles
 WHERE agency_id = $1 AND id = $2 FOR UPDATE`,
  findClientProfile: `SELECT id, status, assigned_agent_id FROM matrimony.member_profiles
 WHERE agency_id = $1 AND id = $2`,

  // The main approved photo of any profile of the agency that was not erased, for staff weighing a candidate.
  // $3 picks one of them by its id instead (any approved photo, for the full view of a person).
  personPhoto: `SELECT ph.storage_key FROM matrimony.profile_photos ph
 JOIN matrimony.member_profiles mp ON mp.agency_id = ph.agency_id AND mp.id = ph.profile_id
 WHERE ph.agency_id = $1 AND ph.profile_id = $2 AND ph.status = 'published' AND mp.erased_at IS NULL
   AND ($3::uuid IS NULL OR ph.id = $3)
 ORDER BY ph.is_primary DESC, ph.sort_order, ph.created_at LIMIT 1`,

  list: `SELECT ${PHOTO_COLUMNS} ${WITH_REVIEW}
 WHERE p.agency_id = $1 AND p.profile_id = $2 AND p.status <> 'removed'
 ORDER BY p.sort_order, p.created_at`,
  find: `SELECT ${PHOTO_COLUMNS} ${WITH_REVIEW}
 WHERE p.agency_id = $1 AND p.profile_id = $2 AND p.id = $3 AND p.status <> 'removed'`,
  count: `SELECT count(*)::int AS n FROM matrimony.profile_photos
 WHERE agency_id = $1 AND profile_id = $2 AND status <> 'removed'`,

  // The same picture already on this profile (a second tap on a slow phone sends it twice).
  sameFile: `SELECT 1 FROM matrimony.profile_photos
 WHERE agency_id = $1 AND profile_id = $2 AND content_hash = $3 AND status <> 'removed' LIMIT 1`,

  // $1 agency, $2 photo id, $3 profile, $4 storage key, $5 size of the main file, $6 uploader, $7 fingerprint of the file.
  insert: `INSERT INTO matrimony.profile_photos
 (agency_id, id, profile_id, storage_key, mime_type, byte_size, uploaded_by_account_id, content_hash, sort_order)
 VALUES ($1, $2, $3, $4, 'image/webp', $5, $6, $7,
   (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM matrimony.profile_photos WHERE agency_id = $1 AND profile_id = $3))`,
  insertReview: `INSERT INTO matrimony.profile_reviews
 (agency_id, profile_id, submitted_by_account_id, kind, photo_id)
 VALUES ($1, $2, $3, 'photo_add', $4)`,
  // An admin's upload for a client: recorded as a review the admin approved at once, so the history stays whole.
  insertApprovedReview: `INSERT INTO matrimony.profile_reviews
 (agency_id, profile_id, submitted_by_account_id, kind, photo_id, status, reviewer_account_id, reviewed_at)
 VALUES ($1, $2, $3, 'photo_add', $4, 'approved', $3, now())`,
  publish: `UPDATE matrimony.profile_photos SET status = 'published'
 WHERE agency_id = $1 AND id = $2 AND status = 'staged'`,
  makeMainIfNone: `UPDATE matrimony.profile_photos SET is_primary = true
 WHERE agency_id = $1 AND id = $2 AND NOT EXISTS (
   SELECT 1 FROM matrimony.profile_photos
   WHERE agency_id = $1 AND profile_id = $3 AND is_primary)`,

  // A removed photo keeps its row (the history stays), loses its place as the main photo and
  // cancels any review still waiting on it.
  markRemoved: `UPDATE matrimony.profile_photos SET status = 'removed', is_primary = false
 WHERE agency_id = $1 AND id = $2`,
  cancelReview: `UPDATE matrimony.profile_reviews SET status = 'cancelled', cancelled_at = now()
 WHERE agency_id = $1 AND photo_id = $2 AND status = 'pending'`,

  clearPrimary: `UPDATE matrimony.profile_photos SET is_primary = false
 WHERE agency_id = $1 AND profile_id = $2 AND is_primary`,
  setPrimary: `UPDATE matrimony.profile_photos SET is_primary = true
 WHERE agency_id = $1 AND id = $2 AND status = 'published'`,
  // When the main photo goes, the next approved one (in the member's order) takes its place.
  promoteNext: `UPDATE matrimony.profile_photos SET is_primary = true
 WHERE agency_id = $1 AND id = (
   SELECT id FROM matrimony.profile_photos
   WHERE agency_id = $1 AND profile_id = $2 AND status = 'published'
   ORDER BY sort_order, created_at LIMIT 1)`,
};
