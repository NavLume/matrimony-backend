/**
 * What the platform owners' panel knows about each client: how they came, the fee agreed with them, their match.
 * $1 is the agency.
 *
 * The platform's share (the owner's rule of 24 December 2026, the third and standing one): 30 % of the total fee agreed
 * with every client on the platform, a match or not. It falls due as the client pays: 30 % of each payment. What a
 * client has not paid yet is only expected, and is dropped when their file is closed or erased.
 */

/** The first website enquiry of each client. */
export const FIRST_LEAD = `
  first_lead AS (
    SELECT DISTINCT ON (client_profile_id) client_profile_id, reference, source
      FROM matrimony.website_leads
     WHERE agency_id = $1 AND client_profile_id IS NOT NULL
     ORDER BY client_profile_id, created_at, id)`;

/** How client `m` came, `first_lead` joined as `f`. `service_mode` never changes after a profile is made, so a login
 *  given later to an office client does not turn them into an online registration. */
export const ORIGIN = `CASE WHEN f.client_profile_id IS NOT NULL THEN 'enquiry'
                            WHEN m.service_mode = 'self_service' THEN 'online' ELSE 'office' END`;

/** The total fee agreed with a client; the parts before and after the match are pieces of it, added up only when no
 *  total was written. */
export const FEES = `
  fees AS (
    SELECT profile_id, coalesce(max(amount) FILTER (WHERE stage = 'total'), sum(amount)) AS fee
      FROM matrimony.client_agreements WHERE agency_id = $1 GROUP BY profile_id)`;

/** What each client paid, without cancelled payments. */
export const PAID = `
  paid AS (
    SELECT profile_id, sum(amount) AS paid FROM matrimony.client_payments
     WHERE agency_id = $1 AND voided_at IS NULL GROUP BY profile_id)`;

/**
 * The matched clients and the day they were matched. A match recorded as a couple gives the day. A client whose status
 * staff set to "matched" by hand (the other side is not on the platform) has the day of that change. An undone match
 * takes the client out again.
 */
export const MATCHED_CLIENTS = `
  couples AS (
    SELECT v.id, min(c.matched_at) AS at
      FROM matrimony.couple_matches c CROSS JOIN LATERAL (VALUES (c.profile_a), (c.profile_b)) v(id)
     WHERE c.agency_id = $1 AND c.undone_at IS NULL GROUP BY v.id),
  by_hand AS (
    SELECT m.id, coalesce(max(e.created_at), m.updated_at) AS at
      FROM matrimony.member_profiles m
      LEFT JOIN matrimony.event_outbox e ON e.agency_id = $1 AND e.event ->> 'type' = 'profile.status_changed'
        AND e.event ->> 'subjectId' = m.id::text
     WHERE m.agency_id = $1 AND m.status = 'matched' AND m.id NOT IN (SELECT id FROM couples)
     GROUP BY m.id, m.updated_at),
  matched AS (
    SELECT id AS profile_id, (at AT TIME ZONE 'Asia/Dhaka')::date AS matched_on
      FROM (SELECT * FROM couples UNION ALL SELECT * FROM by_hand) every_match)`;
