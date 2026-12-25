import {
  MEMBER_GAP_MINUTES,
  MEMBER_PER_DAY,
  MEMBER_TEMPLATES,
  MEMBER_UPDATES,
  STAFF_GAP_MINUTES,
  STAFF_PER_DAY,
  STAFF_TEMPLATES,
  type NoticeKind,
  type NoticeLine,
} from '../../../bo/notice-email.js';
import type { Transaction } from '../../config/database.js';

/**
 * The inbox lines worth an email (`n`) and their reader (`a`): unread, not older than a day, to a verified address of an
 * active account. An administrator's copy counts only when no active agent looks after the client it is about.
 * $1 agency, $2 member templates, $3 client.update kinds, $4 staff templates.
 */
const WORTH_AN_EMAIL = `n.agency_id = $1 AND n.emailed_at IS NULL AND n.read_at IS NULL
   AND n.created_at > now() - interval '1 day'
   AND a.agency_id = n.agency_id AND a.id = n.recipient_account_id
   AND a.status = 'active' AND a.erased_at IS NULL AND a.email IS NOT NULL AND a.email_verified_at IS NOT NULL
   AND (
     (a.role = 'member' AND (n.template_key = ANY($2::text[])
        OR (n.template_key = 'client.update' AND n.payload->>'what' = ANY($3::text[]))))
     OR (a.role = 'agent' AND n.template_key = ANY($4::text[]))
     OR (a.role = 'admin' AND n.template_key = ANY($4::text[]) AND NOT EXISTS (
        SELECT 1 FROM matrimony.member_profiles p
          JOIN matrimony.accounts g ON g.agency_id = p.agency_id AND g.id = p.assigned_agent_id
           AND g.status = 'active' AND g.id <> a.id
         WHERE p.agency_id = n.agency_id AND p.id = (n.payload->>'forProfileId')::uuid))
   )`;
const KINDS = [
  Object.keys(MEMBER_TEMPLATES),
  Object.keys(MEMBER_UPDATES),
  Object.keys(STAFF_TEMPLATES),
];
const TODAY = `date_trunc('day', now() AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka'`;

/** What waits to be emailed, and what was (see bo/notice-email.ts). */
export class NoticeEmailRepository {
  /** People with something to be emailed now: past the gap since their last email, and under their daily limit. */
  async waiting(tx: Transaction, agencyId: string, limit: number): Promise<string[]> {
    const result = await tx.query(
      `SELECT n.recipient_account_id AS id
         FROM matrimony.notifications n, matrimony.accounts a
        WHERE ${WORTH_AN_EMAIL}
          AND NOT EXISTS (
            SELECT 1 FROM matrimony.outbound_emails e
             WHERE e.agency_id = $1 AND e.account_id = a.id
               AND e.created_at > now() - make_interval(mins => CASE WHEN a.role = 'member' THEN $5::int ELSE $6::int END))
          AND (SELECT count(*) FROM matrimony.outbound_emails e
                WHERE e.agency_id = $1 AND e.account_id = a.id AND e.created_at >= ${TODAY})
              < CASE WHEN a.role = 'member' THEN $7::int ELSE $8::int END
        GROUP BY n.recipient_account_id
        ORDER BY min(n.created_at)
        LIMIT $9`,
      [
        agencyId,
        ...KINDS,
        MEMBER_GAP_MINUTES,
        STAFF_GAP_MINUTES,
        MEMBER_PER_DAY,
        STAFF_PER_DAY,
        limit,
      ],
    );
    return (result.rows as { id: string }[]).map((row) => row.id);
  }

  /** Takes one person's lines in a single statement, so two API processes never send the same line. */
  async claim(tx: Transaction, agencyId: string, accountId: string) {
    const result = await tx.query(
      `UPDATE matrimony.notifications n SET emailed_at = now()
         FROM matrimony.accounts a
        WHERE ${WORTH_AN_EMAIL} AND a.id = $5
        RETURNING n.id, n.template_key AS template, n.payload->>'what' AS what, a.email, a.locale`,
      [agencyId, ...KINDS, accountId],
    );
    const rows = result.rows as (NoticeLine & { id: string; email: string; locale: string })[];
    const first = rows[0];
    return first
      ? {
          email: first.email,
          locale: (first.locale === 'en' ? 'en' : 'bn') as 'bn' | 'en',
          ids: rows.map((row) => row.id),
          lines: rows.map(({ template, what }) => ({ template, what })),
        }
      : null;
  }

  /** The email did not go: its lines wait for the next try. */
  async release(tx: Transaction, agencyId: string, ids: readonly string[]): Promise<void> {
    await tx.query(
      `UPDATE matrimony.notifications SET emailed_at = NULL WHERE agency_id = $1 AND id = ANY($2::uuid[])`,
      [agencyId, ids],
    );
  }

  async log(
    tx: Transaction,
    agencyId: string,
    accountId: string,
    kinds: readonly NoticeKind[],
    status: 'sent' | 'failed',
  ): Promise<void> {
    await tx.query(
      `INSERT INTO matrimony.outbound_emails (agency_id, account_id, kinds, status) VALUES ($1, $2, $3, $4)`,
      [agencyId, accountId, kinds, status],
    );
  }

  /** How many went out today (Bangladesh time), for the agency's daily limit. */
  async sentToday(tx: Transaction, agencyId: string): Promise<number> {
    const result = await tx.query(
      `SELECT count(*)::int AS n FROM matrimony.outbound_emails
        WHERE agency_id = $1 AND status = 'sent' AND created_at >= ${TODAY}`,
      [agencyId],
    );
    return (result.rows[0] as { n: number }).n;
  }
}
