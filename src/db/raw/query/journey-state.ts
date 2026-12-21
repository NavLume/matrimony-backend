import { profileQueries } from './profile.js';

/** Current facts for one client. Use one read so a review or receipt cannot change between tracks. */
export const journeyStateQuery = `WITH profile AS (${profileQueries.byId}),
  connections AS (
    SELECT id FROM matrimony.interests WHERE agency_id = $1 AND status = 'accepted'
      AND (sender_profile_id = $2 OR recipient_profile_id = $2)
  ), payments AS (
    SELECT r.stage, sum(p.amount) AS paid
      FROM matrimony.payment_requests r
      JOIN matrimony.client_payments p ON (p.agency_id, p.request_id) = (r.agency_id, r.id)
     WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.status = 'confirmed' AND p.voided_at IS NULL
     GROUP BY r.stage
  )
  SELECT profile.*, (SELECT row_to_json(c) FROM (${profileQueries.contact}) c) AS contact,
         (SELECT row_to_json(p) FROM (${profileQueries.preferences}) p) AS preferences,
         m.visibility_choice,
         -- On unless the admin turned it off (7 December 2026), as parseSettings reads it.
         COALESCE((SELECT (ag.settings->'trial'->>'enabled') IS DISTINCT FROM 'false'
                     FROM matrimony.agencies ag WHERE ag.id = $1), true)
           AS trial_enabled,
         m.verified_at IS NOT NULL AS verified, m.matching_override_at IS NOT NULL AS override,
         (SELECT v.status FROM matrimony.profile_verifications v
           WHERE v.agency_id = $1 AND v.profile_id = $2 AND v.status <> 'withdrawn'
           ORDER BY v.submitted_at DESC, v.id DESC LIMIT 1) AS verification_status,
         (SELECT a.amount FROM matrimony.client_agreements a
           WHERE a.agency_id = $1 AND a.profile_id = $2 AND a.stage = 'registration') AS before_match,
         (SELECT a.amount FROM matrimony.client_agreements a
           WHERE a.agency_id = $1 AND a.profile_id = $2 AND a.stage = 'success') AS after_match,
         EXISTS (SELECT 1 FROM matrimony.client_agreements a
           WHERE a.agency_id = $1 AND a.profile_id = $2 AND a.stage = 'total') AS agreed_total,
         COALESCE((SELECT paid FROM payments WHERE stage = 'registration'), 0) AS paid_before,
         COALESCE((SELECT paid FROM payments WHERE stage = 'success'), 0) AS paid_after,
         EXISTS (SELECT 1 FROM matrimony.payment_requests r
           JOIN matrimony.payment_claims c ON (c.agency_id, c.request_id) = (r.agency_id, r.id)
           WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.stage = 'registration'
             AND r.status = 'claimed' AND c.status = 'pending') AS pending_payment,
         COALESCE((SELECT sum(r.amount) FROM matrimony.payment_requests r
           WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.stage = 'registration'
             AND r.status = 'open'), 0) AS open_before,
         EXISTS (SELECT 1 FROM matrimony.profile_cvs c
           WHERE c.agency_id = $1 AND c.profile_id = $2 AND c.status = 'published') AS has_published_file,
         (SELECT c.status FROM matrimony.profile_cvs c
           WHERE c.agency_id = $1 AND c.profile_id = $2 AND c.status IN ('pending', 'rejected')
           ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS file_status,
         EXISTS (SELECT 1 FROM matrimony.profile_photos p
           WHERE p.agency_id = $1 AND p.profile_id = $2 AND p.status = 'published') AS has_published_photo,
         (SELECT r.status FROM matrimony.profile_reviews r
           WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.kind = 'photo_add' AND r.status <> 'cancelled'
           ORDER BY (r.status = 'pending') DESC, r.created_at DESC, r.id DESC LIMIT 1) AS photo_review,
         EXISTS (SELECT 1 FROM matrimony.client_candidates c
           WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = 'released') AS has_released,
         EXISTS (SELECT 1 FROM connections) AS has_connection,
         EXISTS (SELECT 1 FROM matrimony.meetings t JOIN connections c ON c.id = t.interest_id
           WHERE t.agency_id = $1 AND t.status IN ('scheduled', 'done')) AS has_meeting,
         EXISTS (SELECT 1 FROM matrimony.couple_matches k WHERE k.agency_id = $1 AND k.undone_at IS NULL
           AND (k.profile_a = $2 OR k.profile_b = $2)) AS matched
    FROM profile JOIN matrimony.member_profiles m ON m.agency_id = $1 AND m.id = profile.id`;
