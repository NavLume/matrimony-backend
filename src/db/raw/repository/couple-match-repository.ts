import type { Transaction } from '../../config/database.js';
import type { AdminStory } from '../../../bo/success-story.js';
import { profileQueries } from '../query/profile.js';
import { MAX_PAYMENT_AMOUNT } from '../../../bo/payment.js';
import type { OwnMatch } from '../../../bo/story-answer.js';
import type { LaterState, MatchStory, SideInstalment } from '../../../bo/match-request.js';

type Row = Record<string, unknown>;

/** The consent a story's source needs before it is published (the same rule as the database check of migration 071). */
const CAN_PUBLISH = `CASE WHEN source = 'manual' THEN consent_recorded_at IS NOT NULL
       ELSE consent_a_at IS NOT NULL AND consent_b_at IS NOT NULL END`;

const STORY_COLUMNS = `id, source, names, story, story_year, to_char(wedding_date, 'YYYY-MM-DD') AS wedding_date, status,
       ${CAN_PUBLISH} AS can_publish, consent_note, consent_recorded_at, photo_file IS NOT NULL AS has_photo,
       removed_at IS NOT NULL AS removed, created_at, published_at`;

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : null);

function toAdminStory(row: Row): AdminStory {
  return {
    id: row.id as string,
    source: row.source as AdminStory['source'],
    names: (row.names as AdminStory['names'] | null) ?? {},
    story: (row.story as AdminStory['story']) ?? null,
    year: (row.story_year as number | null) ?? null,
    weddingDate: (row.wedding_date as string | null) ?? null,
    status: row.status as AdminStory['status'],
    canPublish: row.can_publish === true,
    consentNote: (row.consent_note as string | null) ?? null,
    consentRecordedAt: iso(row.consent_recorded_at),
    hasPhoto: row.has_photo === true,
    removed: row.removed === true,
    createdAt: iso(row.created_at) ?? '',
    publishedAt: iso(row.published_at),
  };
}

/** What an admin writes on a story added by hand. */
export interface ManualStoryWrite {
  names: Record<string, string>;
  text: Record<string, string>;
  year: number | null;
  weddingDate: string | null;
  /** How the couple gave permission; null when they have not (yet). */
  consentNote: string | null;
  by: string;
}

/** A match request as stored (match payment flow, 16 December 2026). */
export interface StoredMatchRequest {
  id: string;
  status: 'open' | 'matched' | 'cancelled';
  startedBy: string;
  startedByName: string | null;
  startedAt: string;
  note: string | null;
  story: MatchStory | null;
  closedAt: string | null;
}

export interface MatchProfile {
  id: string;
  fullName: string;
  memberCode: string;
  status: string;
  assignedAgentId: string | null;
}

/** The matched step: one record per matched connection, and the success story that may follow. */
export class CoupleMatchRepository {
  async interest(tx: Transaction, agencyId: string, interestId: string) {
    const result = await tx.query(
      `SELECT id, status, sender_profile_id, recipient_profile_id
         FROM matrimony.interests WHERE agency_id = $1 AND id = $2 FOR UPDATE`,
      [agencyId, interestId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          id: row.id as string,
          status: row.status as string,
          aId: row.sender_profile_id as string,
          bId: row.recipient_profile_id as string,
        }
      : null;
  }

  async profile(
    tx: Transaction,
    agencyId: string,
    profileId: string,
  ): Promise<MatchProfile | null> {
    const result = await tx.query(
      `SELECT id, full_name, member_code, status, assigned_agent_id
         FROM matrimony.member_profiles WHERE agency_id = $1 AND id = $2 FOR UPDATE`,
      [agencyId, profileId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          id: row.id as string,
          fullName: row.full_name as string,
          memberCode: row.member_code as string,
          status: row.status as string,
          assignedAgentId: (row.assigned_agent_id as string | null) ?? null,
        }
      : null;
  }

  async existing(tx: Transaction, agencyId: string, interestId: string): Promise<boolean> {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.couple_matches WHERE agency_id = $1 AND interest_id = $2 AND undone_at IS NULL`,
      [agencyId, interestId],
    );
    return result.rows.length > 0;
  }

  /** Both clients leave the search: they stop being published and their other waiting proposals end. */
  async matchProfile(tx: Transaction, agencyId: string, profileId: string): Promise<void> {
    await tx.query(profileQueries.updateStatus, [agencyId, profileId, 'matched']);
    await tx.query(profileQueries.withdrawOpenRequests, [agencyId, profileId, 'interest.matched']);
  }

  /**
   * Opens the after-match request for a client who has a fee plan (a registration and a total agreement) and a
   * success amount above zero, when none is open yet. Returns the new request's id, or null when there is nothing
   * to open or the reference code was taken (the caller tries again with another).
   */
  async openSuccessRequest(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    reference: string,
    by: string,
  ): Promise<string | null> {
    const result = await tx.query(
      `INSERT INTO matrimony.payment_requests (agency_id, profile_id, stage, amount, reference_code, created_by)
       SELECT $1, $2, 'success', s.amount, $3, $4
         FROM matrimony.client_agreements s
        WHERE s.agency_id = $1 AND s.profile_id = $2 AND s.stage = 'success' AND s.amount > 0
          AND EXISTS (SELECT 1 FROM matrimony.client_agreements r
                       WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.stage = 'registration')
          AND EXISTS (SELECT 1 FROM matrimony.client_agreements t
                       WHERE t.agency_id = $1 AND t.profile_id = $2 AND t.stage = 'total')
          AND NOT EXISTS (SELECT 1 FROM matrimony.payment_requests q
                           WHERE q.agency_id = $1 AND q.profile_id = $2 AND q.stage = 'success' AND q.status <> 'cancelled')
          AND NOT EXISTS (SELECT 1 FROM matrimony.fee_instalments i
                           WHERE i.agency_id = $1 AND i.profile_id = $2 AND i.removed_at IS NULL)
       ON CONFLICT DO NOTHING RETURNING id`,
      [agencyId, profileId, reference, by],
    );
    return (result.rows[0]?.id as string | undefined) ?? null;
  }

  async wantsSuccessRequest(
    tx: Transaction,
    agencyId: string,
    profileId: string,
  ): Promise<boolean> {
    const result = await tx.query(
      `SELECT 1 FROM matrimony.client_agreements s
        WHERE s.agency_id = $1 AND s.profile_id = $2 AND s.stage = 'success' AND s.amount > 0
          AND EXISTS (SELECT 1 FROM matrimony.client_agreements r WHERE r.agency_id = $1 AND r.profile_id = $2 AND r.stage = 'registration')
          AND EXISTS (SELECT 1 FROM matrimony.client_agreements t WHERE t.agency_id = $1 AND t.profile_id = $2 AND t.stage = 'total')
          AND NOT EXISTS (SELECT 1 FROM matrimony.payment_requests q
                           WHERE q.agency_id = $1 AND q.profile_id = $2 AND q.stage = 'success' AND q.status <> 'cancelled')
          -- A client with instalments has each one opened by their agent, never by the match itself.
          AND NOT EXISTS (SELECT 1 FROM matrimony.fee_instalments i
                           WHERE i.agency_id = $1 AND i.profile_id = $2 AND i.removed_at IS NULL)`,
      [agencyId, profileId],
    );
    return result.rows.length > 0;
  }

  async agencyAppCode(tx: Transaction, agencyId: string): Promise<string | null> {
    const result = await tx.query('SELECT app_code FROM matrimony.agencies WHERE id = $1', [
      agencyId,
    ]);
    return (result.rows[0]?.app_code as string | null) ?? null;
  }

  /** An undone match closes an after-match request nobody has paid or reported yet. */
  async cancelOpenSuccessRequests(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    by: string,
  ) {
    await tx.query(
      `UPDATE matrimony.payment_requests SET status = 'cancelled', cancelled_by = $3, cancel_reason = 'match_undone'
        WHERE agency_id = $1 AND profile_id = $2 AND stage = 'success' AND status = 'open'
          AND instalment_id IS NULL`,
      [agencyId, profileId, by],
    );
  }

  /** Sets what a client agreed to pay as the success fee. */
  async setSuccessFee(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    amount: number,
    by: string,
  ): Promise<boolean> {
    // A client with instalments keeps the parts their agent set; the match does not change them.
    const instalments = await tx.query(
      `SELECT 1 FROM matrimony.fee_instalments
        WHERE agency_id = $1 AND profile_id = $2 AND removed_at IS NULL LIMIT 1`,
      [agencyId, profileId],
    );
    if (instalments.rows.length > 0) return true;
    const result = await tx.query(
      `WITH fee_plan AS (
         SELECT registration.amount + $3::bigint AS total
           FROM matrimony.client_agreements registration
           JOIN matrimony.client_agreements total USING (agency_id, profile_id)
          WHERE registration.agency_id = $1 AND registration.profile_id = $2
            AND registration.stage = 'registration' AND total.stage = 'total'
       ), recalculate AS (
         UPDATE matrimony.client_agreements SET amount = fee_plan.total, set_by = $4, updated_at = now()
           FROM fee_plan
          WHERE agency_id = $1 AND profile_id = $2 AND stage = 'total' AND fee_plan.total <= $5
       )
       INSERT INTO matrimony.client_agreements (agency_id, profile_id, stage, amount, set_by)
       SELECT $1, $2, 'success', $3, $4 WHERE NOT EXISTS (SELECT 1 FROM fee_plan WHERE total > $5)
       ON CONFLICT (agency_id, profile_id, stage)
       DO UPDATE SET amount = EXCLUDED.amount, set_by = EXCLUDED.set_by, updated_at = now()
       RETURNING profile_id`,
      [agencyId, profileId, amount, by, MAX_PAYMENT_AMOUNT],
    );
    return result.rows.length > 0;
  }

  async insertMatch(
    tx: Transaction,
    agencyId: string,
    m: { interestId: string; a: string; b: string; by: string; note: string | null },
  ): Promise<string> {
    const result = await tx.query(
      `INSERT INTO matrimony.couple_matches (agency_id, interest_id, profile_a, profile_b, matched_by, note)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [agencyId, m.interestId, m.a, m.b, m.by, m.note],
    );
    return (result.rows[0] as Row).id as string;
  }

  async insertStory(
    tx: Transaction,
    agencyId: string,
    s: {
      matchId: string;
      names: Record<string, string>;
      text: Record<string, string>;
      year: number | null;
      consentA: boolean;
      consentB: boolean;
      by: string;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO matrimony.success_stories
         (agency_id, match_id, names, story, story_year, consent_a_at, consent_b_at, consent_by, created_by)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5,
               CASE WHEN $6::boolean THEN now() END, CASE WHEN $7::boolean THEN now() END,
               CASE WHEN $6::boolean OR $7::boolean THEN $8::uuid END, $8)`,
      [
        agencyId,
        s.matchId,
        JSON.stringify(s.names),
        Object.keys(s.text).length > 0 ? JSON.stringify(s.text) : null,
        s.year,
        s.consentA,
        s.consentB,
        s.by,
      ],
    );
  }

  /** The story of a match, with whether both clients agreed. Null when there is none. */
  async storyOfInterest(tx: Transaction, agencyId: string, interestId: string) {
    const result = await tx.query(
      `SELECT st.id, st.status, (st.consent_a_at IS NOT NULL AND st.consent_b_at IS NOT NULL) AS both_ok
         FROM matrimony.success_stories st
         JOIN matrimony.couple_matches m ON m.agency_id = st.agency_id AND m.id = st.match_id
        WHERE st.agency_id = $1 AND m.interest_id = $2 AND m.undone_at IS NULL`,
      [agencyId, interestId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          id: row.id as string,
          status: row.status as 'draft' | 'published' | 'hidden',
          consentBoth: row.both_ok === true,
        }
      : null;
  }

  async setStoryStatus(
    tx: Transaction,
    agencyId: string,
    storyId: string,
    status: 'published' | 'hidden',
  ): Promise<{ changed: boolean; consentBoth: boolean } | null> {
    const found = await tx.query(
      `SELECT ${CAN_PUBLISH} AS both_ok
         FROM matrimony.success_stories WHERE agency_id = $1 AND id = $2 FOR UPDATE`,
      [agencyId, storyId],
    );
    const row = found.rows[0] as Row | undefined;
    if (!row) return null;
    const consentBoth = row.both_ok === true;
    if (status === 'published' && !consentBoth) return { changed: false, consentBoth };
    await tx.query(
      `UPDATE matrimony.success_stories
          SET status = $3, updated_at = now(),
              published_at = CASE WHEN $3 = 'published' THEN coalesce(published_at, now()) ELSE published_at END
        WHERE agency_id = $1 AND id = $2`,
      [agencyId, storyId, status],
    );
    return { changed: true, consentBoth };
  }

  /**
   * Removes a story's names and words for good (the row stays, empty and hidden, with who, when and why), and clears
   * the couple's consents so it can never be published again. 'missing' when there is no such story.
   */
  async removeStory(
    tx: Transaction,
    agencyId: string,
    storyId: string,
    by: string,
    reason: string,
  ): Promise<'removed' | 'missing' | 'already'> {
    const found = await tx.query(
      `SELECT removed_at IS NOT NULL AS removed FROM matrimony.success_stories
        WHERE agency_id = $1 AND id = $2 FOR UPDATE`,
      [agencyId, storyId],
    );
    const row = found.rows[0] as Row | undefined;
    if (!row) return 'missing';
    if (row.removed === true) return 'already';
    await tx.query(
      `UPDATE matrimony.success_stories
          SET names = '{}'::jsonb, story = NULL, story_year = NULL, status = 'hidden',
              photo_file = NULL, wedding_date = NULL,
              consent_a_at = NULL, consent_b_at = NULL, consent_by = NULL, published_at = NULL,
              consent_recorded_at = NULL, consent_recorded_by = NULL, consent_note = NULL,
              removed_at = now(), removed_by = $3, removed_reason = $4, updated_at = now()
        WHERE agency_id = $1 AND id = $2`,
      [agencyId, storyId, by, reason],
    );
    return 'removed';
  }

  /** The stored photo file of a story, if it has one (read before the story is removed, so the file can be deleted). */
  async storyPhotoFile(tx: Transaction, agencyId: string, storyId: string): Promise<string | null> {
    const result = await tx.query(
      `SELECT photo_file FROM matrimony.success_stories WHERE agency_id = $1 AND id = $2`,
      [agencyId, storyId],
    );
    return ((result.rows[0] as Row | undefined)?.photo_file as string | null | undefined) ?? null;
  }

  /** The match standing for a connection, if there is one. */
  async standingMatch(tx: Transaction, agencyId: string, interestId: string) {
    const result = await tx.query(
      `SELECT id FROM matrimony.couple_matches
        WHERE agency_id = $1 AND interest_id = $2 AND undone_at IS NULL FOR UPDATE`,
      [agencyId, interestId],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? (row.id as string) : null;
  }

  /** Marks the match undone, with who did it and why. The record stays. */
  async undoMatch(
    tx: Transaction,
    agencyId: string,
    matchId: string,
    by: string,
    reason: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE matrimony.couple_matches SET undone_at = now(), undone_by = $3, undo_reason = $4
        WHERE agency_id = $1 AND id = $2 AND undone_at IS NULL`,
      [agencyId, matchId, by, reason],
    );
  }

  /** A client who was matched goes back to active; any other status (changed by hand since) is left alone. */
  async reopenProfile(tx: Transaction, agencyId: string, profileId: string): Promise<void> {
    await tx.query(
      `UPDATE matrimony.member_profiles SET status = 'active'
        WHERE agency_id = $1 AND id = $2 AND status = 'matched'`,
      [agencyId, profileId],
    );
  }

  /** Every success story of the agency, from a match or added by hand, newest first. */
  async listStories(tx: Transaction, agencyId: string, limit: number): Promise<AdminStory[]> {
    const result = await tx.query(
      `SELECT ${STORY_COLUMNS} FROM matrimony.success_stories
        WHERE agency_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [agencyId, limit],
    );
    return (result.rows as Row[]).map(toAdminStory);
  }

  async story(tx: Transaction, agencyId: string, storyId: string): Promise<AdminStory | null> {
    const result = await tx.query(
      `SELECT ${STORY_COLUMNS} FROM matrimony.success_stories WHERE agency_id = $1 AND id = $2`,
      [agencyId, storyId],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? toAdminStory(row) : null;
  }

  /** A story added by hand; the permission is recorded now, by the admin, when a note is given. Returns its id. */
  async insertManualStory(
    tx: Transaction,
    agencyId: string,
    s: ManualStoryWrite & { publish: boolean },
  ): Promise<string> {
    const result = await tx.query(
      `INSERT INTO matrimony.success_stories
         (agency_id, source, match_id, names, story, story_year, wedding_date,
          consent_recorded_at, consent_recorded_by, consent_note, status, published_at, created_by)
       VALUES ($1, 'manual', NULL, $2::jsonb, $3::jsonb, $4, $5::date,
               CASE WHEN $6::text IS NOT NULL THEN now() END, CASE WHEN $6::text IS NOT NULL THEN $7::uuid END, $6,
               CASE WHEN $8::boolean THEN 'published' ELSE 'draft' END, CASE WHEN $8::boolean THEN now() END, $7)
       RETURNING id`,
      [
        agencyId,
        JSON.stringify(s.names),
        Object.keys(s.text).length > 0 ? JSON.stringify(s.text) : null,
        s.year,
        s.weddingDate,
        s.consentNote,
        s.by,
        s.publish,
      ],
    );
    return (result.rows[0] as Row).id as string;
  }

  /** The state of a story an admin is about to edit, locked. Null when there is no such story. */
  async lockStoryForEdit(tx: Transaction, agencyId: string, storyId: string) {
    const result = await tx.query(
      `SELECT source, status, removed_at IS NOT NULL AS removed, consent_note
         FROM matrimony.success_stories WHERE agency_id = $1 AND id = $2 FOR UPDATE`,
      [agencyId, storyId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          source: row.source as AdminStory['source'],
          status: row.status as AdminStory['status'],
          removed: row.removed === true,
          consentNote: (row.consent_note as string | null) ?? null,
        }
      : null;
  }

  /**
   * Replaces the words, date and permission of a story added by hand. The permission keeps its time and author while
   * the note stays the same; a new note is recorded now, by this admin; none clears it.
   */
  async updateManualStory(
    tx: Transaction,
    agencyId: string,
    storyId: string,
    s: ManualStoryWrite,
  ): Promise<void> {
    await tx.query(
      `UPDATE matrimony.success_stories
          SET names = $3::jsonb, story = $4::jsonb, story_year = $5, wedding_date = $6::date,
              consent_recorded_at = CASE WHEN $7::text IS NULL THEN NULL
                                         WHEN consent_note IS NOT DISTINCT FROM $7::text THEN consent_recorded_at
                                         ELSE now() END,
              consent_recorded_by = CASE WHEN $7::text IS NULL THEN NULL
                                         WHEN consent_note IS NOT DISTINCT FROM $7::text THEN consent_recorded_by
                                         ELSE $8::uuid END,
              consent_note = $7, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND source = 'manual' AND removed_at IS NULL`,
      [
        agencyId,
        storyId,
        JSON.stringify(s.names),
        Object.keys(s.text).length > 0 ? JSON.stringify(s.text) : null,
        s.year,
        s.weddingDate,
        s.consentNote,
        s.by,
      ],
    );
  }

  /** The success story of a match is hidden, whatever it was (a published one stops showing at once). */
  async hideStoryOfMatch(tx: Transaction, agencyId: string, matchId: string): Promise<void> {
    await tx.query(
      `UPDATE matrimony.success_stories SET status = 'hidden', updated_at = now()
        WHERE agency_id = $1 AND match_id = $2 AND status <> 'hidden'`,
      [agencyId, matchId],
    );
  }

  // ---- the member's own answer about their story (Phase 7, migration 092) ---------------------------------------

  /** The signed-in member's current (not undone) match, with what the story question needs; null when there is none. */
  async ownMatch(tx: Transaction, agencyId: string, accountId: string): Promise<OwnMatch | null> {
    const result = await tx.query(
      `SELECT k.id AS match_id, m.id AS profile_id, (k.profile_a = m.id) AS is_a,
              pa.full_name AS a_name, pb.full_name AS b_name,
              (SELECT a.amount FROM matrimony.client_agreements a
                WHERE a.agency_id = $1 AND a.profile_id = m.id AND a.stage = 'success') AS after_match,
              COALESCE((SELECT sum(cp.amount) FROM matrimony.payment_requests r
                          JOIN matrimony.client_payments cp ON (cp.agency_id, cp.request_id) = (r.agency_id, r.id)
                         WHERE r.agency_id = $1 AND r.profile_id = m.id AND r.stage = 'success'
                           AND r.status = 'confirmed' AND cp.voided_at IS NULL), 0) AS paid_after,
              (SELECT sa.answer FROM matrimony.story_answers sa
                WHERE sa.agency_id = $1 AND sa.match_id = k.id AND sa.profile_id = m.id) AS answer
         FROM matrimony.member_profiles m
         JOIN matrimony.couple_matches k
           ON k.agency_id = m.agency_id AND k.undone_at IS NULL AND (k.profile_a = m.id OR k.profile_b = m.id)
         JOIN matrimony.member_profiles pa ON pa.agency_id = k.agency_id AND pa.id = k.profile_a
         JOIN matrimony.member_profiles pb ON pb.agency_id = k.agency_id AND pb.id = k.profile_b
        WHERE m.agency_id = $1 AND m.owner_account_id = $2
        ORDER BY k.matched_at DESC
        LIMIT 1`,
      [agencyId, accountId],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) return null;
    return {
      matchId: row.match_id as string,
      profileId: row.profile_id as string,
      side: row.is_a === true ? 'a' : 'b',
      names: { a: (row.a_name as string | null) ?? '', b: (row.b_name as string | null) ?? '' },
      afterMatch: row.after_match === null ? null : Number(row.after_match),
      paidAfter: Number(row.paid_after),
      answer: (row.answer as boolean | null) ?? null,
    };
  }

  async saveStoryAnswer(
    tx: Transaction,
    agencyId: string,
    a: { matchId: string; profileId: string; answer: boolean; by: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO matrimony.story_answers (agency_id, match_id, profile_id, answer, answered_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (agency_id, match_id, profile_id)
       DO UPDATE SET answer = EXCLUDED.answer, answered_by = EXCLUDED.answered_by, answered_at = now()`,
      [agencyId, a.matchId, a.profileId, a.answer, a.by],
    );
  }

  /** The match's success story, locked, unless it was removed; null when there is none. */
  async storyOfMatch(
    tx: Transaction,
    agencyId: string,
    matchId: string,
  ): Promise<{ id: string; removed: boolean } | null> {
    const result = await tx.query(
      `SELECT id, removed_at IS NOT NULL AS removed FROM matrimony.success_stories
        WHERE agency_id = $1 AND match_id = $2 FOR UPDATE`,
      [agencyId, matchId],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? { id: row.id as string, removed: row.removed === true } : null;
  }

  /**
   * One side's consent on a match story, from the member's own answer. Taking it away also hides a published story,
   * since a published story needs both sides' consent.
   */
  async setStoryConsent(
    tx: Transaction,
    agencyId: string,
    storyId: string,
    side: 'a' | 'b',
    yes: boolean,
    by: string,
  ): Promise<void> {
    const column = side === 'a' ? 'consent_a_at' : 'consent_b_at';
    await tx.query(
      `UPDATE matrimony.success_stories
          SET ${column} = CASE WHEN $3::boolean THEN COALESCE(${column}, now()) END,
              status = CASE WHEN NOT $3::boolean AND status = 'published' THEN 'hidden' ELSE status END,
              consent_by = $4, updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND removed_at IS NULL`,
      [agencyId, storyId, yes, by],
    );
  }

  // ---- Match requests (match payment flow, step 2, 16 December 2026) ----

  /** The request of a proposal: the open one, else the one whose match still stands. Locked when `lock`. */
  async matchRequest(
    tx: Transaction,
    agencyId: string,
    interestId: string,
    lock = false,
  ): Promise<StoredMatchRequest | null> {
    const result = await tx.query(
      `SELECT r.id, r.status, r.started_by, a.display_name AS started_name, r.started_at, r.note, r.story,
              r.closed_at
         FROM matrimony.match_requests r
         LEFT JOIN matrimony.accounts a ON a.agency_id = r.agency_id AND a.id = r.started_by
         LEFT JOIN matrimony.couple_matches m ON m.agency_id = r.agency_id AND m.id = r.match_id
        WHERE r.agency_id = $1 AND r.interest_id = $2
          AND (r.status = 'open' OR (r.status = 'matched' AND m.undone_at IS NULL))
        ORDER BY r.started_at DESC LIMIT 1 ${lock ? 'FOR UPDATE OF r' : ''}`,
      [agencyId, interestId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          id: row.id as string,
          status: row.status as StoredMatchRequest['status'],
          startedBy: row.started_by as string,
          startedByName: (row.started_name as string | null) ?? null,
          startedAt: (row.started_at as Date).toISOString(),
          note: (row.note as string | null) ?? null,
          story: (row.story as MatchStory | null) ?? null,
          closedAt: row.closed_at ? (row.closed_at as Date).toISOString() : null,
        }
      : null;
  }

  /** Opens a request with its two sides. Null when another one is already open (the unique index). */
  async insertMatchRequest(
    tx: Transaction,
    agencyId: string,
    r: {
      interestId: string;
      by: string;
      note: string | null;
      story: MatchStory | null;
      sides: string[];
    },
  ): Promise<string | null> {
    const result = await tx.query(
      `INSERT INTO matrimony.match_requests (agency_id, interest_id, started_by, note, story)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (agency_id, interest_id) WHERE status = 'open' DO NOTHING RETURNING id`,
      [agencyId, r.interestId, r.by, r.note, r.story ? JSON.stringify(r.story) : null],
    );
    const id = (result.rows[0] as Row | undefined)?.id as string | undefined;
    if (!id) return null;
    await tx.query(
      `INSERT INTO matrimony.match_request_sides (agency_id, request_id, profile_id)
       SELECT $1, $2, unnest($3::uuid[])`,
      [agencyId, id, r.sides],
    );
    return id;
  }

  async updateMatchRequest(
    tx: Transaction,
    agencyId: string,
    id: string,
    patch: { note?: string | null; story?: MatchStory | null },
  ): Promise<void> {
    await tx.query(
      `UPDATE matrimony.match_requests
          SET note = CASE WHEN $3::boolean THEN $4 ELSE note END,
              story = CASE WHEN $5::boolean THEN $6::jsonb ELSE story END,
              updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND status = 'open'`,
      [
        agencyId,
        id,
        patch.note !== undefined,
        patch.note ?? null,
        patch.story !== undefined,
        patch.story ? JSON.stringify(patch.story) : null,
      ],
    );
  }

  /** Ends an open request: matched (with its match) or cancelled. */
  async closeMatchRequest(
    tx: Transaction,
    agencyId: string,
    id: string,
    end: { status: 'matched'; matchId: string; by: string } | { status: 'cancelled'; by: string },
  ): Promise<void> {
    await tx.query(
      `UPDATE matrimony.match_requests
          SET status = $3, match_id = $4, closed_by = $5, closed_at = now(), updated_at = now()
        WHERE agency_id = $1 AND id = $2 AND status = 'open'`,
      [agencyId, id, end.status, end.status === 'matched' ? end.matchId : null, end.by],
    );
  }

  /** The "take it later" answer of each side of a request, with the names of who asked and who decided. */
  async laterOfSides(
    tx: Transaction,
    agencyId: string,
    requestId: string,
  ): Promise<Map<string, LaterState>> {
    const result = await tx.query(
      `SELECT s.profile_id, to_char(s.later_on, 'YYYY-MM-DD') AS later_on, s.later_note, s.later_status,
              s.decline_reason, l.display_name AS later_name, d.display_name AS decided_name
         FROM matrimony.match_request_sides s
         LEFT JOIN matrimony.accounts l ON l.agency_id = s.agency_id AND l.id = s.later_by
         LEFT JOIN matrimony.accounts d ON d.agency_id = s.agency_id AND d.id = s.decided_by
        WHERE s.agency_id = $1 AND s.request_id = $2 AND s.later_status IS NOT NULL`,
      [agencyId, requestId],
    );
    return new Map(
      result.rows.map((row: Row) => [
        row.profile_id as string,
        {
          dueOn: row.later_on as string,
          note: row.later_note as string,
          status: row.later_status as LaterState['status'],
          declineReason: (row.decline_reason as string | null) ?? null,
          requestedBy: (row.later_name as string | null) ?? null,
          decidedBy: (row.decided_name as string | null) ?? null,
        },
      ]),
    );
  }

  /** Records (or replaces) a side's "take it later". `approvedBy` set = an admin asked: approved at once. */
  async setLater(
    tx: Transaction,
    agencyId: string,
    requestId: string,
    profileId: string,
    later: { dueOn: string; note: string; by: string; approvedBy: string | null },
  ): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.match_request_sides
          SET later_on = $4, later_note = $5, later_by = $6, later_at = now(),
              later_status = CASE WHEN $7::uuid IS NULL THEN 'pending' ELSE 'approved' END,
              decided_by = $7::uuid, decided_at = CASE WHEN $7::uuid IS NULL THEN NULL ELSE now() END,
              decline_reason = NULL
        WHERE agency_id = $1 AND request_id = $2 AND profile_id = $3 RETURNING 1`,
      [agencyId, requestId, profileId, later.dueOn, later.note, later.by, later.approvedBy],
    );
    return result.rows.length > 0;
  }

  async clearLater(tx: Transaction, agencyId: string, requestId: string, profileId: string) {
    await tx.query(
      `UPDATE matrimony.match_request_sides
          SET later_on = NULL, later_note = NULL, later_by = NULL, later_at = NULL, later_status = NULL,
              decided_by = NULL, decided_at = NULL, decline_reason = NULL, ready_notified_at = NULL
        WHERE agency_id = $1 AND request_id = $2 AND profile_id = $3`,
      [agencyId, requestId, profileId],
    );
  }

  /**
   * Notes that the other side was told this side is ready. True only the first time (the UPDATE claims it), so two
   * rounds at once never tell twice.
   */
  async markReadyNotified(
    tx: Transaction,
    agencyId: string,
    requestId: string,
    profileId: string,
  ): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.match_request_sides SET ready_notified_at = now()
        WHERE agency_id = $1 AND request_id = $2 AND profile_id = $3 AND ready_notified_at IS NULL
        RETURNING 1`,
      [agencyId, requestId, profileId],
    );
    return result.rows.length > 0;
  }

  /** An admin's decision on a waiting "take it later". False when nothing was waiting. */
  async decideLater(
    tx: Transaction,
    agencyId: string,
    requestId: string,
    profileId: string,
    decision: { approve: boolean; by: string; reason: string | null },
  ): Promise<boolean> {
    const result = await tx.query(
      `UPDATE matrimony.match_request_sides
          SET later_status = CASE WHEN $4::boolean THEN 'approved' ELSE 'declined' END,
              decided_by = $5, decided_at = now(),
              decline_reason = CASE WHEN $4::boolean THEN NULL ELSE $6 END
        WHERE agency_id = $1 AND request_id = $2 AND profile_id = $3 AND later_status = 'pending'
        RETURNING 1`,
      [agencyId, requestId, profileId, decision.approve, decision.by, decision.reason],
    );
    return result.rows.length > 0;
  }

  /** The date of an approved "take it later" becomes the due date of what is still unpaid before the match. */
  async setDueOfOwedBefore(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    dueOn: string,
    by: string,
  ) {
    await tx.query(
      `UPDATE matrimony.fee_instalments i
          SET due_on = $3, updated_by = $4, updated_at = now()
        WHERE i.agency_id = $1 AND i.profile_id = $2 AND i.removed_at IS NULL AND i.before_match
          AND NOT EXISTS (SELECT 1 FROM matrimony.payment_requests q
                           WHERE q.agency_id = i.agency_id AND q.instalment_id = i.id AND q.status = 'confirmed')`,
      [agencyId, profileId, dueOn, by],
    );
  }

  /** A client's instalments with where each stands (from the newest request that is not cancelled). */
  async sideInstalments(
    tx: Transaction,
    agencyId: string,
    profileId: string,
  ): Promise<SideInstalment[]> {
    const result = await tx.query(
      `SELECT i.id, i.name, i.amount::bigint AS amount, to_char(i.due_on, 'YYYY-MM-DD') AS due_on, i.before_match,
              q.status AS request_status, q.reference_code
         FROM matrimony.fee_instalments i
         LEFT JOIN LATERAL (
           SELECT status, reference_code FROM matrimony.payment_requests
            WHERE agency_id = i.agency_id AND instalment_id = i.id AND status <> 'cancelled'
            ORDER BY created_at DESC LIMIT 1) q ON true
        WHERE i.agency_id = $1 AND i.profile_id = $2 AND i.removed_at IS NULL
        ORDER BY i.position, i.created_at, i.id`,
      [agencyId, profileId],
    );
    return result.rows.map((row: Row) => ({
      id: row.id as string,
      name: row.name as string,
      amount: Number(row.amount),
      dueOn: (row.due_on as string | null) ?? null,
      beforeMatch: row.before_match === true,
      status:
        row.request_status === 'confirmed'
          ? 'paid'
          : row.request_status === 'claimed'
            ? 'claimed'
            : row.request_status
              ? 'open'
              : 'not_open',
      referenceCode: (row.reference_code as string | null) ?? null,
    }));
  }

  /** The name of the agent who looks after a client. */
  async agentName(tx: Transaction, agencyId: string, accountId: string): Promise<string | null> {
    const result = await tx.query(
      'SELECT display_name FROM matrimony.accounts WHERE agency_id = $1 AND id = $2',
      [agencyId, accountId],
    );
    return ((result.rows[0] as Row | undefined)?.display_name as string | null) ?? null;
  }

  /** The active admins of the agency (who decide a "take it later" and stand in for a client with no agent). */
  async adminIds(tx: Transaction, agencyId: string): Promise<string[]> {
    const result = await tx.query(
      `SELECT id FROM matrimony.accounts
        WHERE agency_id = $1 AND role = 'admin' AND status = 'active' ORDER BY created_at, id`,
      [agencyId],
    );
    return result.rows.map((row: Row) => row.id as string);
  }

  /** An inbox line for staff about a match request. `forProfileId` is the client page it opens. */
  async notifyStaff(
    tx: Transaction,
    agencyId: string,
    recipient: string,
    template: string,
    payload: { forProfileId: string; aboutProfileId: string; interestId: string; what?: string },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO matrimony.notifications (agency_id, recipient_account_id, event_key, template_key, payload)
       VALUES ($1, $2, $3 || ':' || gen_random_uuid()::text, $3, $4::jsonb)`,
      [agencyId, recipient, template, JSON.stringify(payload)],
    );
  }

  /** The open requests of the agency, oldest first (the round that records the ones whose sides became ready). */
  async openMatchRequests(tx: Transaction, agencyId: string, limit: number): Promise<string[]> {
    const result = await tx.query(
      `SELECT interest_id FROM matrimony.match_requests
        WHERE agency_id = $1 AND status = 'open' ORDER BY started_at LIMIT $2`,
      [agencyId, limit],
    );
    return result.rows.map((row: Row) => row.interest_id as string);
  }

  /** The open requests a client is a side of. */
  async openRequestsOf(tx: Transaction, agencyId: string, profileId: string): Promise<string[]> {
    const result = await tx.query(
      `SELECT r.interest_id FROM matrimony.match_requests r
         JOIN matrimony.match_request_sides s ON s.agency_id = r.agency_id AND s.request_id = r.id
        WHERE r.agency_id = $1 AND r.status = 'open' AND s.profile_id = $2`,
      [agencyId, profileId],
    );
    return result.rows.map((row: Row) => row.interest_id as string);
  }

  /**
   * At the match, the next instalment nobody asked for yet is opened for payment (the after-match ones, and those
   * taken later). Returns the new request's id, or null when nothing is left to open or the reference was taken.
   */
  async openNextInstalment(
    tx: Transaction,
    agencyId: string,
    profileId: string,
    reference: string,
    by: string,
  ): Promise<string | null> {
    const result = await tx.query(
      `INSERT INTO matrimony.payment_requests
         (agency_id, profile_id, stage, amount, reference_code, created_by, instalment_id)
       SELECT $1, $2, CASE WHEN i.position = 1 THEN 'registration' ELSE 'success' END, i.amount, $3, $4, i.id
         FROM matrimony.fee_instalments i
        WHERE i.agency_id = $1 AND i.profile_id = $2 AND i.removed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM matrimony.payment_requests q
                           WHERE q.agency_id = i.agency_id AND q.instalment_id = i.id AND q.status <> 'cancelled')
        ORDER BY i.position LIMIT 1
       ON CONFLICT DO NOTHING RETURNING id`,
      [agencyId, profileId, reference, by],
    );
    return ((result.rows[0] as Row | undefined)?.id as string | undefined) ?? null;
  }
}
