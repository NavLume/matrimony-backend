import {
  JOURNEY_LIMIT,
  type Journey,
  type JourneyEvent,
  type JourneyEventKind,
  type JourneyStateFacts,
  type JourneyWait,
  type WaitKind,
  officeLine,
} from '../../../bo/journey.js';
import { parseSettings } from '../../../bo/agency-settings.js';
import { parsePublicConfig } from '../../../bo/public-config.js';
import type { Transaction } from '../../config/database.js';
import { mapProfile } from '../mapper/profile.js';
import { journeyStateQuery } from '../query/journey-state.js';

type Row = Record<string, unknown>;

export interface JourneyProfile {
  id: string;
  memberCode: string;
  fullName: string;
  status: string;
  assignedAgentId: string | null;
  ownerAccountId: string | null;
}

// Until the person is named (registered for someone else with the short form), the one who registered.
const PROFILE = `p.id, p.member_code, p.status, p.assigned_agent_id, p.owner_account_id,
 COALESCE(NULLIF(p.full_name, ''), (SELECT o.display_name FROM matrimony.accounts o
   WHERE o.agency_id = p.agency_id AND o.id = p.owner_account_id), '') AS full_name`;

const profileOf = (row: Row | undefined): JourneyProfile | null =>
  row
    ? {
        id: row.id as string,
        memberCode: row.member_code as string,
        fullName: row.full_name as string,
        status: row.status as string,
        assignedAgentId: (row.assigned_agent_id as string | null) ?? null,
        ownerAccountId: (row.owner_account_id as string | null) ?? null,
      }
    : null;

// Every proposal that involves the client, with who the other person is. A request still waiting for the
// agent's review is the sender's alone to see: the person asked is not shown it, so it is not listed for them.
const MY_INTERESTS = `my AS (
  SELECT x.*, (x.sender_profile_id = $2) AS i_sent,
         CASE WHEN x.sender_profile_id = $2 THEN x.recipient_profile_id ELSE x.sender_profile_id END AS other_id
    FROM matrimony.interests x
   WHERE x.agency_id = $1 AND (x.sender_profile_id = $2 OR x.recipient_profile_id = $2)
     AND (x.sender_profile_id = $2 OR x.status <> 'in_review')
)`;

// $1 agency, $2 profile. One row per thing that happened, with the other person when there is one.
const EVENTS = `WITH ${MY_INTERESTS}, ev AS (
  SELECT 'profile_submitted'::text AS kind, r.created_at AS at, NULL::uuid AS other_id, false AS show_name,
         NULL::text AS detail, NULL::int AS count
    FROM matrimony.profile_reviews r
   WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.kind = 'initial_submission'
  UNION ALL
  SELECT CASE r.status WHEN 'approved' THEN 'profile_approved' ELSE 'profile_rejected' END, r.reviewed_at,
         NULL, false, NULL, NULL
    FROM matrimony.profile_reviews r
   WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.kind = 'initial_submission'
     AND r.status IN ('approved', 'rejected') AND r.reviewed_at IS NOT NULL
  UNION ALL
  SELECT 'verification_sent', v.submitted_at, NULL, false, NULL, NULL
    FROM matrimony.profile_verifications v
   WHERE v.agency_id = $1 AND v.profile_id = $2 AND v.status <> 'withdrawn'
  UNION ALL
  SELECT CASE v.status WHEN 'approved' THEN 'verification_approved' ELSE 'verification_rejected' END,
         v.decided_at, NULL, false, NULL, NULL
    FROM matrimony.profile_verifications v
   WHERE v.agency_id = $1 AND v.profile_id = $2 AND v.status IN ('approved', 'rejected') AND v.decided_at IS NOT NULL
  UNION ALL
  SELECT 'agent_assigned', a.created_at, NULL, false, g.display_name, NULL
    FROM matrimony.client_assignments a
    JOIN matrimony.accounts g ON g.agency_id = a.agency_id AND g.id = a.to_agent_id
   WHERE a.agency_id = $1 AND a.profile_id = $2 AND a.to_agent_id IS NOT NULL
  UNION ALL
  SELECT 'candidates_released', date_trunc('hour', c.decided_at), NULL, false, NULL, count(*)::int
    FROM matrimony.client_candidates c
   WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = 'released' AND c.decided_at IS NOT NULL
   GROUP BY date_trunc('hour', c.decided_at)
  UNION ALL
  SELECT 'proposal_sent', m.created_at, m.other_id, false, NULL, NULL FROM my m WHERE m.i_sent
  UNION ALL
  SELECT 'proposal_forwarded', m.reviewed_at, m.other_id, false, NULL, NULL FROM my m
   WHERE m.i_sent AND m.reviewed_at IS NOT NULL AND NOT (m.status = 'declined' AND m.responded_at IS NULL)
  UNION ALL
  SELECT 'proposal_not_forwarded', coalesce(m.reviewed_at, m.updated_at), m.other_id, false, NULL, NULL FROM my m
   WHERE m.i_sent AND m.status = 'declined' AND m.responded_at IS NULL
  UNION ALL
  SELECT 'proposal_declined_by_them', m.responded_at, m.other_id, false, NULL, NULL FROM my m
   WHERE m.i_sent AND m.status = 'declined' AND m.responded_at IS NOT NULL
  UNION ALL
  SELECT 'proposal_received', coalesce(m.reviewed_at, m.created_at), m.other_id, false, NULL, NULL FROM my m
   WHERE NOT m.i_sent
  UNION ALL
  SELECT 'proposal_declined_by_me', m.responded_at, m.other_id, false, NULL, NULL FROM my m
   WHERE NOT m.i_sent AND m.status = 'declined' AND m.responded_at IS NOT NULL
  UNION ALL
  SELECT 'proposal_accepted', m.responded_at, m.other_id, true, NULL, NULL FROM my m
   WHERE m.status = 'accepted' AND m.responded_at IS NOT NULL
  UNION ALL
  SELECT 'proposal_withdrawn', m.updated_at, m.other_id, false, NULL, NULL FROM my m
   WHERE m.i_sent AND m.status = 'withdrawn'
  UNION ALL
  SELECT CASE WHEN m.i_sent THEN 'contact_shared_by_me' ELSE 'contact_shared_by_them' END,
         m.sender_contact_consent_at, m.other_id, true, NULL, NULL FROM my m
   WHERE m.status = 'accepted' AND m.sender_contact_consent_at IS NOT NULL
  UNION ALL
  SELECT CASE WHEN m.i_sent THEN 'contact_shared_by_them' ELSE 'contact_shared_by_me' END,
         m.recipient_contact_consent_at, m.other_id, true, NULL, NULL FROM my m
   WHERE m.status = 'accepted' AND m.recipient_contact_consent_at IS NOT NULL
  UNION ALL
  SELECT 'meeting_scheduled', t.created_at, m.other_id, true, t.kind, NULL
    FROM matrimony.meetings t JOIN my m ON m.id = t.interest_id AND m.status = 'accepted'
   WHERE t.agency_id = $1 AND t.status <> 'cancelled'
  UNION ALL
  SELECT 'meeting_done', t.updated_at, m.other_id, true, t.kind, NULL
    FROM matrimony.meetings t JOIN my m ON m.id = t.interest_id AND m.status = 'accepted'
   WHERE t.agency_id = $1 AND t.status = 'done'
  UNION ALL
  SELECT 'matched', k.matched_at,
         CASE WHEN k.profile_a = $2 THEN k.profile_b ELSE k.profile_a END, true, NULL, NULL
    FROM matrimony.couple_matches k
   WHERE k.agency_id = $1 AND (k.profile_a = $2 OR k.profile_b = $2)
  UNION ALL
  SELECT 'unmatched', k.undone_at,
         CASE WHEN k.profile_a = $2 THEN k.profile_b ELSE k.profile_a END, true, NULL, NULL
    FROM matrimony.couple_matches k
   WHERE k.agency_id = $1 AND (k.profile_a = $2 OR k.profile_b = $2) AND k.undone_at IS NOT NULL
  UNION ALL
  SELECT 'terms_recorded', s.created_at, NULL, false, s.version::text, NULL
    FROM matrimony.client_service_terms s WHERE s.agency_id = $1 AND s.profile_id = $2
  UNION ALL
  SELECT 'terms_confirmed', s.acknowledged_at, NULL, false, s.version::text, NULL
    FROM matrimony.client_service_terms s
   WHERE s.agency_id = $1 AND s.profile_id = $2 AND s.acknowledged_at IS NOT NULL
)
SELECT ev.kind, ev.at, ev.detail, ev.count, p.member_code,
       CASE WHEN $3::boolean OR ev.show_name THEN p.full_name END AS full_name
  FROM ev LEFT JOIN matrimony.member_profiles p ON p.agency_id = $1 AND p.id = ev.other_id
 WHERE ev.at IS NOT NULL
 ORDER BY ev.at DESC, ev.kind
 LIMIT $4`;

// $1 agency, $2 profile, $3 staff view. What each side is waiting for, with since when.
const WAITING = `WITH ${MY_INTERESTS}, w AS (
  SELECT 'profile_review'::text AS kind, 'agency'::text AS side, r.created_at AS since, NULL::uuid AS other_id
    FROM matrimony.profile_reviews r
   WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.status = 'pending' AND r.kind IN ('initial_submission', 'field_update')
  UNION ALL
  SELECT 'verification', 'agency', v.submitted_at, NULL
    FROM matrimony.profile_verifications v WHERE v.agency_id = $1 AND v.profile_id = $2 AND v.status = 'pending'
  UNION ALL
  SELECT 'proposal_review', 'agency', coalesce(m.review_started_at, m.created_at), m.other_id
    FROM my m WHERE m.i_sent AND m.status = 'in_review'
  UNION ALL
  SELECT 'meeting_outcome', 'agency', t.scheduled_at, m.other_id
    FROM matrimony.meetings t JOIN my m ON m.id = t.interest_id
   WHERE t.agency_id = $1 AND t.status = 'scheduled' AND t.scheduled_at < now()
  UNION ALL
  SELECT 'answer_request', 'you', coalesce(m.reviewed_at, m.created_at), m.other_id
    FROM my m WHERE NOT m.i_sent AND m.status = 'pending'
  UNION ALL
  SELECT 'confirm_terms', 'you', s.created_at, NULL
    FROM matrimony.client_service_terms s
   WHERE s.agency_id = $1 AND s.profile_id = $2 AND s.acknowledged_at IS NULL
     AND s.version = (SELECT max(version) FROM matrimony.client_service_terms WHERE agency_id = $1 AND profile_id = $2)
  UNION ALL
  SELECT 'their_answer', 'others', coalesce(m.reviewed_at, m.created_at), m.other_id
    FROM my m WHERE m.i_sent AND m.status = 'pending'
)
SELECT w.kind, w.side, w.since, p.member_code,
       CASE WHEN $3::boolean THEN p.full_name END AS full_name
  FROM w LEFT JOIN matrimony.member_profiles p ON p.agency_id = $1 AND p.id = w.other_id
 ORDER BY w.since ASC`;

// $1 agency, $2 profile.
const COUNTS = `WITH ${MY_INTERESTS}
SELECT
  (SELECT count(*) FROM matrimony.client_candidates c
    WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = 'released')::int AS released,
  (SELECT count(*) FROM my WHERE i_sent)::int AS sent,
  (SELECT count(*) FROM my WHERE NOT i_sent)::int AS received,
  (SELECT count(*) FROM my WHERE status = 'accepted')::int AS accepted,
  (SELECT count(*) FROM matrimony.meetings t JOIN my m ON m.id = t.interest_id
    WHERE t.agency_id = $1 AND t.status <> 'cancelled')::int AS meetings,
  (SELECT count(*) FROM matrimony.client_candidates c
    WHERE c.agency_id = $1 AND c.client_profile_id = $2 AND c.state = 'released'
      AND c.decided_at >= now() - interval '7 days')::int AS week_sent,
  (SELECT count(DISTINCT f.viewer) FROM (
     SELECT c.client_profile_id AS viewer FROM matrimony.client_candidates c
      WHERE c.agency_id = $1 AND c.candidate_profile_id = $2 AND c.state = 'released'
        AND c.decided_at >= now() - interval '7 days'
     UNION
     SELECT v.viewer_profile_id FROM matrimony.trial_views v
      WHERE v.agency_id = $1 AND v.viewed_profile_id = $2
        AND v.view_date >= (now() AT TIME ZONE 'Asia/Dhaka')::date - 6
   ) f)::int AS week_shown`;

// The adviser's name and what `officeLine` picks the member's number to call from.
const CONTACT = `
  SELECT (SELECT display_name FROM matrimony.accounts WHERE agency_id = $1 AND id = $2) AS adviser,
         (SELECT branch_slug FROM matrimony.accounts WHERE agency_id = $1 AND id = $2) AS agent_branch,
         (SELECT work_phone FROM matrimony.accounts WHERE agency_id = $1 AND id = $2 AND status = 'active')
           AS adviser_phone,
         a.settings,
         (SELECT o.welcome_seen_at IS NOT NULL FROM matrimony.member_profiles p
            JOIN matrimony.accounts o ON o.agency_id = p.agency_id AND o.id = p.owner_account_id
           WHERE p.agency_id = $1 AND p.id = $3) AS welcome_seen,
         a.public_config,
         NULLIF(btrim(a.public_config->'contact'->>'phone'), '') AS contact_phone,
         NULLIF(btrim(a.public_config->'contact'->'hours'->>'bn'), '') AS hours_bn,
         NULLIF(btrim(a.public_config->'contact'->'hours'->>'en'), '') AS hours_en,
         (SELECT NULLIF(btrim(b->>'phone'), '')
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.public_config->'branches') = 'array'
                                           THEN a.public_config->'branches' ELSE '[]'::jsonb END) b
           WHERE NULLIF(btrim(b->>'phone'), '') IS NOT NULL LIMIT 1) AS branch_phone
    FROM matrimony.agencies a WHERE a.id = $1`;

const person = (row: Row) =>
  row.member_code
    ? { memberCode: row.member_code as string, fullName: (row.full_name as string | null) ?? null }
    : null;

/** Reads what the platform recorded about one client's search. Nothing is written. */
export class JourneyRepository {
  async stateFacts(
    tx: Transaction,
    agencyId: string,
    profileId: string,
  ): Promise<JourneyStateFacts | null> {
    const {
      rows: [row],
    } = await tx.query(journeyStateQuery, [agencyId, profileId]);
    if (!row) return null;
    const profile = mapProfile(row, row.contact, row.preferences);
    return {
      data: profile.data,
      profileStatus: profile.status,
      hasAccount: profile.ownerId !== null,
      verified: row.verified === true,
      override: row.override === true,
      verificationStatus: row.verification_status,
      beforeMatch: row.before_match === null ? null : Number(row.before_match),
      afterMatch: row.after_match === null ? null : Number(row.after_match),
      agreedTotal: row.agreed_total === true,
      paidBefore: Number(row.paid_before),
      paidAfter: Number(row.paid_after),
      pendingPayment: row.pending_payment === true,
      openBefore: Number(row.open_before ?? 0),
      hasPublishedFile: row.has_published_file === true,
      fileStatus: row.file_status,
      hasPublishedPhoto: row.has_published_photo === true,
      photoReview: row.photo_review,
      visibility: (row.visibility_choice ?? null) as JourneyStateFacts['visibility'],
      trialEnabled: row.trial_enabled === true,
      hasReleased: row.has_released === true,
      hasConnection: row.has_connection === true,
      hasMeeting: row.has_meeting === true,
      matched: row.matched === true,
    };
  }

  async profileById(tx: Transaction, agencyId: string, profileId: string) {
    const result = await tx.query(
      `SELECT ${PROFILE}
         FROM matrimony.member_profiles p WHERE agency_id = $1 AND id = $2`,
      [agencyId, profileId],
    );
    return profileOf(result.rows[0] as Row | undefined);
  }

  async ownProfile(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query(
      `SELECT ${PROFILE}
         FROM matrimony.member_profiles p WHERE agency_id = $1 AND owner_account_id = $2`,
      [agencyId, accountId],
    );
    return profileOf(result.rows[0] as Row | undefined);
  }

  /** The member went through the welcome screens; kept once, the first time. */
  async markWelcomeSeen(tx: Transaction, agencyId: string, accountId: string): Promise<void> {
    await tx.query(
      `UPDATE matrimony.accounts SET welcome_seen_at = now()
        WHERE agency_id = $1 AND id = $2 AND welcome_seen_at IS NULL`,
      [agencyId, accountId],
    );
  }

  async journey(
    tx: Transaction,
    agencyId: string,
    profile: JourneyProfile,
    staff: boolean,
  ): Promise<Omit<Journey, 'state'>> {
    const [events, waiting, counts, contact] = await Promise.all([
      tx.query(EVENTS, [agencyId, profile.id, staff, JOURNEY_LIMIT]),
      tx.query(WAITING, [agencyId, profile.id, staff]),
      tx.query(COUNTS, [agencyId, profile.id]),
      tx.query(CONTACT, [agencyId, profile.assignedAgentId, profile.id]),
    ]);
    const reach = (contact.rows[0] as Row | undefined) ?? {};
    // The client's office is their agent's (set by the admin on the Staff page).
    const office = reach.agent_branch
      ? (parsePublicConfig(reach.public_config ?? {}).branches ?? []).find(
          (b) => b.slug === reach.agent_branch,
        )
      : undefined;
    const text = (value: string | null | undefined) => value?.trim() || null;
    const hoursOf = (bn: string | null | undefined, en: string | null | undefined) =>
      text(bn) || text(en) ? { bn: text(bn), en: text(en) } : null;
    const settings = parseSettings(reach.settings ?? {});
    const wait = (side: string): JourneyWait[] =>
      (waiting.rows as Row[])
        .filter((row) => row.side === side)
        .map((row) => ({
          kind: row.kind as WaitKind,
          since: (row.since as Date).toISOString(),
          with: person(row),
        }));
    const c = counts.rows[0] as Row;
    return {
      profile: {
        id: profile.id,
        memberCode: profile.memberCode,
        fullName: profile.fullName,
        status: profile.status,
        hasAgent: profile.assignedAgentId !== null,
        adviserName: (reach.adviser as string | null | undefined) ?? null,
        ...officeLine({
          defaultPhone: settings.leads.adviserPhone,
          whatsappPhone: settings.leads.whatsappPhone,
          contactPhone: (reach.contact_phone as string | null | undefined) ?? null,
          firstBranchPhone: (reach.branch_phone as string | null | undefined) ?? null,
          hours: hoursOf(
            reach.hours_bn as string | null | undefined,
            reach.hours_en as string | null | undefined,
          ),
          office:
            office?.slug && office.name
              ? {
                  slug: office.slug,
                  name: { bn: text(office.name.bn), en: text(office.name.en) },
                  phone: text(office.phone),
                  hours: hoursOf(office.hours?.bn, office.hours?.en),
                }
              : null,
        }),
        welcomeSeen: reach.welcome_seen === true,
        adviserPhone: (reach.adviser_phone as string | null | undefined) ?? null,
      },
      promises: (() => {
        const { promises } = settings;
        return promises.enabled
          ? { reviewDays: promises.reviewDays, firstMatchesDays: promises.firstMatchesDays }
          : null;
      })(),
      summary: {
        released: Number(c.released),
        proposalsSent: Number(c.sent),
        proposalsReceived: Number(c.received),
        accepted: Number(c.accepted),
        meetings: Number(c.meetings),
      },
      week: { sentToYou: Number(c.week_sent), shownToFamilies: Number(c.week_shown) },
      waiting: { onAgency: wait('agency'), onYou: wait('you'), onOthers: wait('others') },
      events: (events.rows as Row[]).map((row): JourneyEvent => ({
        at: (row.at as Date).toISOString(),
        kind: row.kind as JourneyEventKind,
        with: person(row),
        count: row.count === null ? null : Number(row.count),
        detail: (row.detail as string | null) ?? null,
      })),
    };
  }
}
