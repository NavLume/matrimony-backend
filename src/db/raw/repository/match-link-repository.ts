import {
  MATCH_CARDS,
  PEOPLE_LISTED,
  matchLinkPath,
  matchLinkState,
  type MatchAnswers,
  type MatchLink,
  type MatchLinkLead,
} from '../../../bo/match-link.js';
import type { Transaction } from '../../config/database.js';

type Row = Record<string, unknown>;

/** A link as the visitor's page needs it. */
export interface MatchLinkRow {
  id: string;
  label: string;
  createdBy: string;
  /** The display name of an active agent who made it; null for an admin or someone who left. */
  adviser: string | null;
  expiresAt: string;
  closedAt: string | null;
  openedAt: string | null;
  locale: 'bn' | 'en';
  shared: boolean;
  answerCount: number;
  answers: MatchAnswers | null;
  shown: string[];
}

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : null);

const SELECT = `SELECT k.id, k.token, k.label, k.locale, k.created_by, k.created_at, k.expires_at, k.closed_at,
       k.opened_at, k.answered_at, k.answers, cardinality(k.shown) AS shown_count, a.display_name AS created_by_name,
       l.reference, l.name AS lead_name, l.registration_started_at IS NOT NULL AS registered,
       k.shared, k.open_count, v.looked, v.leads, v.people
  FROM matrimony.match_links k
  LEFT JOIN matrimony.accounts a ON a.agency_id = k.agency_id AND a.id = k.created_by
  LEFT JOIN matrimony.website_leads l ON l.agency_id = k.agency_id AND l.id = k.lead_id
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS looked, count(c.lead_id)::int AS leads,
           (SELECT json_agg(p.person ORDER BY p.answered_at DESC) FROM (
              SELECT o.answered_at, json_build_object('answers', o.answers, 'lead', json_build_object(
                       'reference', w.reference, 'name', coalesce(w.name, ''),
                       'registered', w.registration_started_at IS NOT NULL)) AS person
                FROM matrimony.match_links o
                JOIN matrimony.website_leads w ON w.agency_id = o.agency_id AND w.id = o.lead_id
               WHERE o.agency_id = k.agency_id AND o.parent_id = k.id
               ORDER BY o.answered_at DESC LIMIT ${PEOPLE_LISTED}) p) AS people
      FROM matrimony.match_links c
     WHERE c.agency_id = k.agency_id AND c.parent_id = k.id) v ON k.shared`;

const toLink = (row: Row, now: Date): MatchLink => {
  const expiresAt = iso(row.expires_at)!;
  const locale = row.locale as 'bn' | 'en';
  return {
    id: row.id as string,
    label: row.label as string,
    locale,
    path: matchLinkPath({ token: row.token as string, locale }),
    createdBy: { id: row.created_by as string, name: (row.created_by_name as string | null) ?? '' },
    createdAt: iso(row.created_at)!,
    expiresAt,
    state: matchLinkState({ closedAt: iso(row.closed_at), expiresAt }, now),
    openedAt: iso(row.opened_at),
    answeredAt: iso(row.answered_at),
    answers: (row.answers as MatchAnswers | null) ?? null,
    shown: Number(row.shown_count),
    lead: row.reference
      ? {
          reference: row.reference as string,
          name: (row.lead_name as string | null) ?? '',
          registered: row.registered === true,
        }
      : null,
    visits:
      row.shared === true
        ? {
            opened: Number(row.open_count),
            looked: Number(row.looked),
            leads: Number(row.leads),
            people: (row.people as { lead: MatchLinkLead; answers: MatchAnswers }[] | null) ?? [],
          }
        : null,
  };
};

/**
 * Who may be shown to somebody outside: published, the wanted gender, religion and age, and not a person whose
 * visibility answer keeps them with their adviser. $1 agency, $2 gender, $3 religion, $4 and $5 ages.
 */
const FITS = `FROM matrimony.member_profiles m
  LEFT JOIN matrimony.partner_preferences p ON p.agency_id = m.agency_id AND p.profile_id = m.id
 WHERE m.agency_id = $1 AND m.status = 'active' AND m.gender = $2 AND m.religion_code = $3
   AND (m.visibility_choice IS NULL OR m.visibility_choice <= 2) AND NOT m.website_hidden
   AND m.date_of_birth <= ((now() AT TIME ZONE 'Asia/Dhaka')::date - make_interval(years => $4::int))
   AND m.date_of_birth > ((now() AT TIME ZONE 'Asia/Dhaka')::date - make_interval(years => $5::int + 1))
   -- The person's own wish counts too: a visitor outside the age they look for is not shown to.
   AND (p.age_min IS NULL OR p.age_min <= $6::int) AND (p.age_max IS NULL OR p.age_max >= $6::int)`;

/** Links staff send to one person each, and the clients who fit what that person answered. */
export class MatchLinkRepository {
  /** An agent reads their own links; an admin (null) every link of the agency. */
  async list(
    tx: Transaction,
    agencyId: string,
    madeBy: string | null,
    now: Date,
  ): Promise<MatchLink[]> {
    const result = await tx.query(
      `${SELECT} WHERE k.agency_id = $1 AND k.parent_id IS NULL AND ($2::uuid IS NULL OR k.created_by = $2)
        ORDER BY k.created_at DESC, k.id LIMIT 500`,
      [agencyId, madeBy],
    );
    return (result.rows as Row[]).map((row) => toLink(row, now));
  }

  async one(tx: Transaction, agencyId: string, id: string, now: Date): Promise<MatchLink | null> {
    const result = await tx.query(
      `${SELECT} WHERE k.agency_id = $1 AND k.id = $2 AND k.parent_id IS NULL`,
      [agencyId, id],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? toLink(row, now) : null;
  }

  /** Stores a link; null when the token is taken (the caller draws another). */
  async insert(
    tx: Transaction,
    agencyId: string,
    link: {
      token: string;
      label: string;
      locale: string;
      createdBy: string;
      expiresAt: Date;
      shared: boolean;
      /** The link for many a visit belongs to. */
      parentId?: string;
    },
  ): Promise<string | null> {
    const result = await tx.query(
      `INSERT INTO matrimony.match_links (agency_id, token, label, locale, created_by, expires_at, shared, parent_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (token) DO NOTHING RETURNING id`,
      [
        agencyId,
        link.token,
        link.label,
        link.locale,
        link.createdBy,
        link.expiresAt,
        link.shared,
        link.parentId ?? null,
      ],
    );
    return ((result.rows[0] as Row | undefined)?.id as string | undefined) ?? null;
  }

  /** Stops a link, and the visits of a link for many with it. */
  async close(tx: Transaction, agencyId: string, id: string) {
    await tx.query(
      `UPDATE matrimony.match_links SET closed_at = coalesce(closed_at, now())
        WHERE agency_id = $1 AND (id = $2 OR parent_id = $2)`,
      [agencyId, id],
    );
  }

  /** Forgets links that stopped before `before` and brought nobody. */
  async forgetOld(tx: Transaction, agencyId: string, before: Date) {
    await tx.query(
      `DELETE FROM matrimony.match_links k WHERE k.agency_id = $1 AND k.expires_at < $2 AND k.lead_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM matrimony.match_links c
                           WHERE c.agency_id = k.agency_id AND c.parent_id = k.id AND c.lead_id IS NOT NULL)`,
      [agencyId, before],
    );
  }

  /** The link behind an address, locked so two answers at once cannot both pick people. */
  async lockByToken(
    tx: Transaction,
    agencyId: string,
    token: string,
  ): Promise<MatchLinkRow | null> {
    const result = await tx.query(
      `SELECT k.*, CASE WHEN a.role = 'agent' AND a.status = 'active' THEN a.display_name END AS adviser
         FROM matrimony.match_links k
         JOIN matrimony.accounts a ON a.agency_id = k.agency_id AND a.id = k.created_by
        WHERE k.agency_id = $1 AND k.token = $2 FOR UPDATE OF k`,
      [agencyId, token],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) return null;
    return {
      id: row.id as string,
      label: row.label as string,
      createdBy: row.created_by as string,
      adviser: (row.adviser as string | null) ?? null,
      expiresAt: iso(row.expires_at)!,
      closedAt: iso(row.closed_at),
      openedAt: iso(row.opened_at),
      locale: row.locale as 'bn' | 'en',
      shared: row.shared === true,
      answerCount: Number(row.answer_count),
      answers: (row.answers as MatchAnswers | null) ?? null,
      shown: row.shown as string[],
    };
  }

  /** A link for many counts every opening; one made for a person only notes the first. */
  async countOpening(tx: Transaction, agencyId: string, id: string) {
    await tx.query(
      `UPDATE matrimony.match_links SET opened_at = coalesce(opened_at, now()), open_count = open_count + 1
        WHERE agency_id = $1 AND id = $2`,
      [agencyId, id],
    );
  }

  async markOpened(tx: Transaction, agencyId: string, id: string) {
    await tx.query(
      `UPDATE matrimony.match_links SET opened_at = now()
        WHERE agency_id = $1 AND id = $2 AND opened_at IS NULL`,
      [agencyId, id],
    );
  }

  async saveAnswers(
    tx: Transaction,
    agencyId: string,
    id: string,
    answers: MatchAnswers,
    shown: readonly string[],
  ) {
    await tx.query(
      `UPDATE matrimony.match_links
          SET answers = $3::jsonb, shown = $4::uuid[], answer_count = answer_count + 1, answered_at = now()
        WHERE agency_id = $1 AND id = $2`,
      [agencyId, id, JSON.stringify(answers), [...shown]],
    );
  }

  /** The best fits first (a photo, the same district, verified, newest), and how many fit in all. */
  async fits(
    tx: Transaction,
    agencyId: string,
    answers: MatchAnswers,
    limit: number,
  ): Promise<{ ids: string[]; total: number }> {
    const result = await tx.query(
      `SELECT m.id, count(*) OVER ()::int AS total ${FITS}
        ORDER BY EXISTS (SELECT 1 FROM matrimony.profile_photos ph
                          WHERE ph.agency_id = m.agency_id AND ph.profile_id = m.id AND ph.status = 'published') DESC,
                 (m.current_district_code IS NOT DISTINCT FROM $7) DESC,
                 (m.verified_at IS NOT NULL) DESC, m.created_at DESC, m.id
        LIMIT $8`,
      [
        agencyId,
        answers.seeking === 'bride' ? 'female' : 'male',
        answers.religionCode,
        answers.ageMin,
        answers.ageMax,
        answers.age,
        answers.districtCode,
        limit,
      ],
    );
    const rows = result.rows as Row[];
    return { ids: rows.map((row) => row.id as string), total: Number(rows[0]?.total ?? 0) };
  }

  /** Of the people a link shows, those who may still be shown (published, not hidden since). */
  async stillShown(tx: Transaction, agencyId: string, ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const result = await tx.query(
      `SELECT id FROM matrimony.member_profiles
        WHERE agency_id = $1 AND id = ANY($2::uuid[]) AND status = 'active' AND NOT website_hidden
          AND (visibility_choice IS NULL OR visibility_choice <= 2)`,
      [agencyId, [...ids]],
    );
    const live = new Set((result.rows as Row[]).map((row) => row.id as string));
    return ids.filter((id) => live.has(id)).slice(0, MATCH_CARDS);
  }
}
